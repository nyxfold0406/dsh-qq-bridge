// 总机：纯程序的本机总控。
//
// 以前总机是一整个 Lily 会话（controlV0.N），但她实际只做三件事：
// 报工作区/会话名单、把「新 N」「接 N」翻成绑定动作、挂了之后回到总机。
// 这些都是确定性的，不需要模型。现在没有绑定会话时 state.sessionId 为空，
// QQ 来的消息直接进这个模块；接通之后才交给真正的会话。
import path from 'node:path'

/** Strip trailing sentence punctuation and an optional leading slash. */
function cleanSwitchText(raw) {
  return String(raw || '')
    .trim()
    .replace(/^[/／]\s*/, '')
    .replace(/[。.!！?？~～\s]+$/g, '')
    .trim()
}

/**
 * Classify one QQ message sent while at the switchboard.
 * Pure function (no I/O) so it can be tested offline.
 *
 * Returns one of:
 *   { type: 'new', index }       新 N / 开 N / 在工作区 N 新开
 *   { type: 'new-name', name }   新 Work / 在 Work 那边新开一个
 *   { type: 'bind', index }      接 N / 连 N / 接旧 N
 *   { type: 'bind-ref', ref }    接 <标题或尾号>
 *   { type: 'number', index }    只发了一个数字 → 需要问新开还是接旧
 *   { type: 'ask-new' }          只说了「新开」没说哪个工作区
 *   { type: 'ask-bind' }         只说了「接」没说哪个会话
 *   { type: 'menu' }             其他 → 报两块号
 */
export function parseSwitchboardInput(raw) {
  const t = cleanSwitchText(raw)
  if (!t) return { type: 'menu' }

  // 只发一个数字：按旧总机的规矩，不猜，问清楚。
  if (/^\d{1,2}$/.test(t)) return { type: 'number', index: Number(t) }

  // ── 新开：数字 ───────────────────────────────────────────────
  let m = /^(?:新开?|开)\s*(\d{1,2})$/.exec(t)
  if (m) return { type: 'new', index: Number(m[1]) }
  m = /^(?:在\s*)?(?:工作区\s*)?(\d{1,2})\s*(?:号\s*)?(?:新开(?:一个)?|开(?:一个)?(?:新(?:的)?)?)$/.exec(t)
  if (m) return { type: 'new', index: Number(m[1]) }

  // ── 新开：工作区名字 ─────────────────────────────────────────
  m = /^(?:新开|新)\s+(.+)$/.exec(t)
  if (m) return { type: 'new-name', name: m[1].trim().replace(/^工作区\s*/, '').trim() }
  m = /^(?:在|去)?\s*(.+?)\s*(?:那边|那里|里|这边)?\s*(?:新开(?:一个)?|开(?:一个)?(?:新(?:的)?)?|开个新的?)$/.exec(t)
  if (m) {
    const name = m[1].trim().replace(/^工作区\s*/, '').trim()
    if (name && !/^(?:一个|个|新|新的|新开|开)$/.test(name)) return { type: 'new-name', name }
  }
  if (/^(?:新开|新|开)(?:一个|个)?(?:新(?:的)?)?$/.test(t)) return { type: 'ask-new' }

  // ── 接旧：数字 ───────────────────────────────────────────────
  m = /^(?:连接|接着|连|接)\s*(?:旧(?:的)?\s*)?第?\s*(\d{1,2})\s*(?:个|条|号)?$/.exec(t)
  if (m) return { type: 'bind', index: Number(m[1]) }

  // ── 接旧：光说「接」/「接旧」或只指了个「那个」 ──────────────
  if (/^(?:连接|接着|连|接)\s*(?:旧(?:的)?)?\s*(?:那个|这个|它|一下)?$/.test(t)) {
    return { type: 'ask-bind' }
  }

  // ── 接旧：标题/尾号 ─────────────────────────────────────────
  m = /^(?:连接|接着|连|接)\s*(?:旧(?:的)?\s*)?(.+)$/.exec(t)
  if (m) {
    const ref = m[1].trim()
    if (ref) return { type: 'bind-ref', ref }
  }

  return { type: 'menu' }
}

/**
 * @param {object} deps
 * @param {object} deps.ctx
 * @param {object} deps.cfg
 * @param {object} deps.log
 * @param {object} deps.state        { sessionId, ownerUin } 访问器
 * @param {Function} deps.setBinding
 * @param {Function} deps.recordError
 * @param {Function} deps.sendText
 * @param {Function} deps.sessionRows
 * @param {Function} deps.listWorkspaces
 * @param {Function} deps.ensureWorkspaceId
 * @param {Function} deps.sessionExists
 * @param {object} deps.DEFAULTS
 */
export function createSwitchboard({
  ctx,
  cfg,
  log,
  state,
  setBinding,
  recordError,
  sendText,
  sessionRows,
  listWorkspaces,
  ensureWorkspaceId,
  sessionExists,
  DEFAULTS,
}) {
  const MAX_MENU_SESSIONS = 10

  function folderName(cwd) {
    if (!cwd) return ''
    return path.basename(String(cwd).replace(/[\\/]+$/, ''))
  }

  /** 两块号：A 工作区（供「新 N」），B 会话（供「接 N」）。按当前状态现读。 */
  async function buildMenu() {
    let names = []
    try {
      names = await listWorkspaces()
    } catch (error) {
      log.warn?.(`bridge: switchboard couldn't list workspaces: ${error instanceof Error ? error.message : String(error)}`)
    }
    let rows = []
    try {
      rows = (await sessionRows(false)).rows
    } catch (error) {
      log.warn?.(`bridge: switchboard couldn't list sessions: ${error instanceof Error ? error.message : String(error)}`)
    }
    const ws = names.length ? names.map((n, i) => `${i + 1} ${n}`).join(' · ') : '（没读到工作区）'
    const shown = rows.slice(0, MAX_MENU_SESSIONS)
    const sessionLines = shown
      .map((s, i) => {
        const meta = []
        if (s.running) meta.push('运行中')
        const where = folderName(s.cwd)
        if (where) meta.push(where)
        meta.push(s.short)
        return `${i + 1}. ${s.title || s.short} — ${meta.join(' · ')}`
      })
      .join('\n')
    const lines = [
      '在，总机。现在没接会话。两块都给你：',
      '',
      'A. 新开（工作区）',
      ws,
      '',
      'B. 接旧（会话）',
      sessionLines || '（没有可接的会话）',
    ]
    if (rows.length > shown.length) lines.push(`还有 ${rows.length - shown.length} 个，发 /会话 看全。`)
    lines.push('', '说「新 N」开新的，说「接 N」接旧的。')
    return lines.join('\n')
  }

  /** Find a workspace by index or (case-insensitive) name. */
  async function resolveWorkspace(ref) {
    const names = await listWorkspaces()
    const want = String(ref || '').trim()
    if (!want) return { ok: false, error: '没说哪个工作区。' }
    if (/^\d+$/.test(want)) {
      const name = names[Number(want) - 1]
      return name
        ? { ok: true, name }
        : { ok: false, error: `没有第 ${want} 个工作区。发「在吗」看名单。` }
    }
    const lower = want.toLowerCase()
    const exact = names.find((n) => n.toLowerCase() === lower)
    if (exact) return { ok: true, name: exact }
    const fuzzy = names.filter((n) => n.toLowerCase().includes(lower))
    if (fuzzy.length === 1) return { ok: true, name: fuzzy[0] }
    if (fuzzy.length > 1) {
      return { ok: false, error: `有 ${fuzzy.length} 个工作区都对得上「${want}」，用编号吧。` }
    }
    return { ok: false, error: `没有这个工作区：${want}。发「在吗」看名单。` }
  }

  /** Open a fresh DSH session in a workspace and bind it. */
  async function openWorkspace(ref) {
    let resolved
    try {
      resolved = await resolveWorkspace(ref)
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    if (!resolved.ok) return resolved
    const name = resolved.name
    const root = cfg.workspacesRoot || DEFAULTS.workspacesRoot
    const cwd = path.join(root, name)
    try {
      const workspaceId = await ensureWorkspaceId(cwd)
      const created = await ctx.sessionController.create(
        workspaceId ? { workspaceId } : { cwd },
      )
      const fresh = String(created.sessionId)
      try {
        await ctx.sessionController.rename({ sessionId: fresh, title: `${name} · QQ` })
      } catch {
        /* cosmetic */
      }
      await setBinding(fresh, `switchboard:new(${name})`, 'plugin')
      return { ok: true, sessionId: fresh, workspace: name, cwd }
    } catch (error) {
      await recordError('switchboard.create', error)
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  }

  /** Bind one existing session row if it still exists. */
  async function bindRow(row, source) {
    if (!row) return { ok: false, error: '没有这个会话。' }
    try {
      if (!(await sessionExists(row.sessionId))) {
        return { ok: false, error: '会话读不到（可能已归档或不存在）。' }
      }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    await setBinding(row.sessionId, source, 'plugin')
    return { ok: true, session: row }
  }

  function boundText(row) {
    const where = folderName(row.cwd)
    const head = `${row.title || row.short}${where ? `（${where}）` : ''}`
    return `已接上：${head}。\n现在 QQ 的消息进这里。`
  }

  /**
   * Handle one QQ private message while unbound. Always replies on QQ.
   */
  async function route(rawText, uin) {
    const target = uin || state.ownerUin
    const reply = (msg) => sendText(target, msg)
    const action = parseSwitchboardInput(rawText)
    try {
      if (action.type === 'number') {
        await reply(
          `${action.index} 是新开还是接旧的？\n` +
            `新 ${action.index} = 在工作区 ${action.index} 新开\n` +
            `接 ${action.index} = 接已有的第 ${action.index} 个会话`,
        )
        return
      }
      if (action.type === 'ask-new') {
        const names = await listWorkspaces()
        const ws = names.length ? names.map((n, i) => `${i + 1} ${n}`).join(' · ') : '（没读到工作区）'
        await reply(`要新开在哪个工作区？\n${ws}\n回「新 N」，N 是工作区编号。`)
        return
      }
      if (action.type === 'ask-bind') {
        await reply('要接哪个旧会话？先发 /会话 看编号，再回「接 N」。')
        return
      }
      if (action.type === 'new') {
        const r = await openWorkspace(String(action.index))
        if (r.ok) {
          await reply(
            `在 ${r.workspace} 开了个新对话（${r.cwd}）。\n现在 QQ 的消息进这里，你说的话那边能接上。`,
          )
        } else {
          await reply(`没开成：${r.error}`)
        }
        return
      }
      if (action.type === 'new-name') {
        const r = await openWorkspace(action.name)
        if (r.ok) {
          await reply(
            `在 ${r.workspace} 开了个新对话（${r.cwd}）。\n现在 QQ 的消息进这里，你说的话那边能接上。`,
          )
        } else {
          await reply(`没开成：${r.error}`)
        }
        return
      }
      if (action.type === 'bind') {
        const { rows } = await sessionRows(false)
        const row = rows[action.index - 1]
        if (!row) {
          await reply(`会话列表里没有第 ${action.index} 条。发 /会话 看一遍再报号。`)
          return
        }
        const r = await bindRow(row, `switchboard:bind(${action.index})`)
        await reply(r.ok ? boundText(row) : `没接上：${r.error}`)
        return
      }
      if (action.type === 'bind-ref') {
        const { rows } = await sessionRows(false)
        const want = action.ref
        const lower = want.toLowerCase()
        let hits = rows.filter(
          (r) => r.sessionId === want || r.short === want || r.sessionId.endsWith(want),
        )
        if (hits.length === 0) {
          hits = rows.filter((r) => String(r.title || '').toLowerCase().includes(lower))
        }
        if (hits.length === 0) {
          await reply(`没找到那个会话：${want}。发 /会话 看一遍名单。`)
          return
        }
        if (hits.length > 1) {
          await reply(`有 ${hits.length} 个会话都对得上「${want}」，发 /会话 看编号再回「接 N」。`)
          return
        }
        const r = await bindRow(hits[0], `switchboard:bind(${want})`)
        await reply(r.ok ? boundText(hits[0]) : `没接上：${r.error}`)
        return
      }
      await reply(await buildMenu())
    } catch (error) {
      await recordError('switchboard', error)
      const detail = error instanceof Error ? error.message : String(error)
      await reply(`总机这边出错了：${detail}`).catch(() => {})
    }
  }

  return { route, buildMenu, parseSwitchboardInput }
}
