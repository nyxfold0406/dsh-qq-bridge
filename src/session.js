// 会话：接线、投递、列会话、挂断。
//
// 这一层不做 QQ 协议的事，只跟 DSH 的 sessionController 打交道。所有函数都
// 以 sessionId 为参数或以 state 里的当前绑定为准，不自己缓存第二份。
//
// 「接线」的含义：state.sessionId 指向哪个会话，QQ 来的消息就投给哪个。
// 空 = 挂在程序总机（src/switchboard.js），不是会话；投递前会先确认那个会话
// 还活着（未被归档/删除），否则解除绑定回落到总机。
import { readFile, readdir } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DEFAULTS } from './config.js'

/**
 * @param {object} deps
 * @param {object} deps.ctx
 * @param {object} deps.cfg
 * @param {object} deps.log
 * @param {Function} deps.sendText
 * @param {object} deps.state      { sessionId, ownerUin } 的 get/set
 * @param {Function} deps.recordError
 * @param {Function} deps.loadState
 * @param {Function} deps.saveState
 * @param {Function} deps.appendAudit
 * @param {Function} deps.setBinding
 */
export function createSession({
  ctx,
  cfg,
  log,
  sendText,
  state,
  recordError,
  loadState,
  saveState,
  appendAudit,
  setBinding,
}) {
  // 「他在手机上」这句提示：每个绑定最多每小时说一次，别每条消息都烧 token。
  let remoteHintSession = ''
  let remoteHintAt = 0
  // 是否已经从 state.json 读过绑定。总机态没有 sessionId，不能每次调用都
  // 重新读盘，否则挂断后又被旧绑定捡回去。
  let bindingLoaded = false

  async function ensureSession() {
    if (state.sessionId) return state.sessionId
    if (bindingLoaded) return ''
    let saved = {}
    try {
      saved = await loadState()
    } catch {
      return ''
    }
    if (saved.ownerUin) state.ownerUin = String(saved.ownerUin)
    bindingLoaded = true
    const candidate = saved.sessionId ? String(saved.sessionId) : ''
    const legacySwitchboard = saved.lilySessionId ? String(saved.lilySessionId) : ''

    // 旧版本把 Lily 总机也存成绑定会话。现在总机是桥里的程序，不再绑定到
    // 任何 controlV0.N 会话；遇到旧总机就迁移成「未接会话」。
    if (!candidate || (legacySwitchboard && candidate === legacySwitchboard)) {
      if (candidate) {
        log.info?.('bridge: legacy switchboard binding migrated to the programmatic switchboard')
        await saveState({ sessionId: '' })
      }
      return ''
    }
    try {
      if (await sessionExists(candidate)) {
        state.sessionId = candidate
        return candidate
      }
    } catch {
      /* treated as unusable below */
    }
    log.warn(`bridge: stored binding ${candidate.slice(-8)} is gone; falling back to switchboard`)
    await saveState({ sessionId: '' })
    await appendAudit({
      at: new Date().toISOString(),
      from: candidate.slice(-8),
      to: '(switchboard)',
      source: 'auto:binding-missing',
      actor: 'plugin',
    })
    return ''
  }

  /** Whether the target session currently has a turn in flight. */
  async function isSessionBusy(sid) {
    try {
      const controller = new AbortController()
      const listed = await ctx.sessionController.list({}, controller.signal)
      const row = (Array.isArray(listed?.items) ? listed.items : []).find(
        (s) => String(s.sessionId) === String(sid),
      )
      return Boolean(row?.running)
    } catch {
      return false
    }
  }

  async function promptSession(text, options = {}) {
    let sid = await ensureSession()
    // 绑定可能被 /qq bind、qq_bind_session 或 /qq off 改过：投递前以 state.json 为准。
    try {
      const persisted = await loadState()
      const onDisk = persisted && persisted.sessionId ? String(persisted.sessionId) : ''
      if (onDisk !== String(state.sessionId || '')) {
        state.sessionId = onDisk || undefined
        sid = onDisk
        log.info?.(`bridge: adopted persisted binding ${onDisk || '(switchboard)'}`)
      }
    } catch {
      /* keep the in-memory binding if state.json cannot be read */
    }
    if (!sid) return { delivered: false, unbound: true }
    // The bound session may have been archived or deleted since the last
    // message. Delivering there would end the turn as `blocked` with no reply,
    // so hand the chat back to the programmatic switchboard instead.
    if (!(await sessionUsable(sid))) {
      await hangupToSwitchboard('auto:binding-unusable')
      if (options.quiet !== true) {
        sendText(
          state.ownerUin,
          '原来接的那个会话不在了（被删或归档），已经转回总机。',
        ).catch(() => {})
      }
      return { delivered: false, unbound: true }
    }
    const busy = await isSessionBusy(sid)
    // Hangup-style instructions jump the queue: waiting behind a long turn
    // would make them useless. Everything else follows the /插队 /排队 switch
    // (state.busyMode), so the owner picks what the next message does while a
    // turn is still running.
    const steerWanted = options.steer === true || state.busyMode === 'steer'
    const mode = busy && steerWanted ? 'steer' : 'queue'
    // A busy session would swallow the message until its turn ends. Say so
    // immediately instead of leaving the owner staring at a silent chat — and
    // say what will actually happen: steer interrupts the running turn, queue
    // waits for it to finish.
    if (busy && options.quiet !== true) {
      sendText(
        state.ownerUin,
        mode === 'steer'
          ? '收到，这边手头那轮还没跑完，消息插队了，打断它先回你。'
          : '收到，这边手头那轮还没跑完，消息排着了，跑完就回你。',
      ).catch(() => {})
    }
    const controller = new AbortController()
    // Text and images ride in one prompt: DSH accepts image parts with base64
    // data, so a photo from the phone reaches the session as a real image.
    const content = []
    // The model must know the sender is on a phone, not at this machine, or it
    // will plan steps that require someone to click/confirm on screen.
    // Say it once per binding (and at most hourly): repeating it every message
    // burns tokens for something the session keeps in history anyway.
    const hintNow = Date.now()
    const hintEvery = Number(cfg.remoteHintEveryMs) || DEFAULTS.remoteHintEveryMs
    const hintDue =
      cfg.remoteHint !== false &&
      options.remoteHint !== false &&
      // 他已经说过自己在电脑前：别再把「你在手机上」那套推给他。
      state.atDesk !== true &&
      (String(sid) !== remoteHintSession || hintNow - remoteHintAt > hintEvery)
    if (hintDue) {
      content.push({
        type: 'text',
        text: String(cfg.remoteHintText || DEFAULTS.remoteHintText),
      })
      remoteHintSession = String(sid)
      remoteHintAt = hintNow
    }
    if (String(text || '').trim()) content.push({ type: 'text', text })
    for (const part of Array.isArray(options.parts) ? options.parts : []) content.push(part)
    if (content.length === 0) content.push({ type: 'text', text: '（空消息）' })
    try {
      await ctx.sessionController.prompt(
        {
          requestId: `qq-${Date.now()}-${randomUUID().slice(0, 8)}`,
          sessionId: sid,
          mode,
          content,
        },
        controller.signal,
      )
    } catch (error) {
      await recordError('session.prompt', error)
      throw error
    }
    return { delivered: true }
  }

  /** One canonical, phone-friendly session list shared by the QQ tools. */
  async function sessionRows(includeNoise = false) {
    const controller = new AbortController()
    const [listed, archived] = await Promise.all([
      ctx.sessionController.list({}, controller.signal),
      archivedSessionIds(),
    ])
    const all = Array.isArray(listed?.items) ? listed.items : []
    const titleOf = (s) => String(s?.projections?.values?.title || '')
    const kept = includeNoise
      ? all
      : all.filter((s) => {
          const id = String(s.sessionId)
          // The bound switchboard must never be hidden, even while its title
          // is still settling right after creation.
          if (state.sessionId && id === String(state.sessionId)) return true
          if (archived.has(id)) return false
          if (s?.blank) return false
          const t = titleOf(s)
          // 历代总机（controlV0.69/70/71…）不该跟正常会话挤在同一个列表里，
          // 只留当前绑定的那一个。要全看用 /任务 all。
          if (/^controlV0\.[0-9]+$/i.test(t)) return false
          if (/^\[dsh-mnemon/i.test(t)) return false
          if (/^[0-9a-f]{6,12}$/i.test(t)) return false
          if (!t && !s?.running) return false
          return true
        })
    const rows = kept.map((s) => {
      const values = s?.projections?.values || {}
      return {
        sessionId: String(s.sessionId),
        short: String(s.sessionId).slice(-8),
        title: String(values.title || ''),
        cwd: s.cwd ? String(s.cwd) : '',
        running: Boolean(s.running),
        updatedAt: s.updatedAt ? new Date(s.updatedAt).toISOString() : '',
        bound: state.sessionId ? String(s.sessionId) === String(state.sessionId) : false,
        // Raw projections: goal / plan / agentTeam / subagent survive a Host
        // restart, so the activity snapshot still has something to say about a
        // session that has emitted no event since this plugin mounted.
        values,
      }
    })
    return { rows, hiddenNoise: all.length - kept.length }
  }

  /** Session ids the user archived; those must not show up in the QQ list. */
  async function archivedSessionIds() {
    try {
      const file = path.join(os.homedir(), '.dsh', 'storages', 'workspace.json')
      const raw = await readFile(file, 'utf8')
      const parsed = JSON.parse(raw)
      const ids = parsed?.global?.archivedSessionIds
      return new Set(Array.isArray(ids) ? ids.map(String) : [])
    } catch (error) {
      // Silent here once hid a missing import for a fortnight: the list then
      // showed every archived session. Say it out loud instead of guessing.
      log.warn?.(
        `bridge: couldn't read archived session ids: ${error instanceof Error ? error.message : String(error)}`,
      )
      return new Set()
    }
  }

  /**
   * Whether a session can still take a turn: it exists and the user has not
   * archived it. An archived session is not "gone" — the core still answers for
   * it — but DSH's archived-session gate ends every turn as `blocked` before a
   * model request, so a message delivered there is silently swallowed.
   */
  async function sessionUsable(sid) {
    const id = String(sid || '')
    if (!id) return false
    const archived = await archivedSessionIds()
    if (archived.has(id)) return false
    return sessionExists(id)
  }

  /**
   * Whether a session exists, across core versions.
   *
   * 0.2.1 answers through `sessionController.inspect(id)` → `{ meta: { id } }`.
   * 0.2.2 removed `inspect`; the passive read there is
   * `state({ state.sessionId }, signal)`, which rejects for an unknown id. The session
   * list answers in every version and doubles as the second opinion when the
   * first call fails transiently, so a hiccup never silently moves the chat.
   */
  async function sessionExists(sid) {
    const id = String(sid || '')
    if (!id) return false
    const controller = ctx.sessionController
    // A QQ message must never hang on a stuck lookup.
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), 5000)
    try {
      if (typeof controller?.state === 'function') {
        await controller.state({ sessionId: id }, abort.signal)
        return true
      }
      if (typeof controller?.inspect === 'function') {
        const inspection = await controller.inspect(id, abort.signal)
        if (inspection?.meta?.id) return true
      }
    } catch {
      /* unknown id, or a core version that answers neither way */
    } finally {
      clearTimeout(timer)
    }
    try {
      const listed = await controller.list({}, abort.signal)
      const rows = Array.isArray(listed?.items) ? listed.items : []
      return rows.some((s) => String(s.sessionId) === id)
    } catch {
      return false
    }
  }

  /** Agent workspaces on this machine, ordered so a number stays stable per call. */
  async function listWorkspaces() {
    const root = cfg.workspacesRoot || DEFAULTS.workspacesRoot
    let entries = []
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
      log.warn(`bridge: cannot read ${root}: ${error instanceof Error ? error.message : String(error)}`)
      return []
    }
    return entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('_'))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, 'en'))
  }

  /** Register (or find) a DSH workspace for one directory, so sessions are grouped. */
  async function ensureWorkspaceId(cwd) {
    const registry = ctx.get('workspaceRegistry')
    if (!registry) return undefined
    try {
      const existing = await registry.resolveByPath(cwd)
      if (existing?.id) return String(existing.id)
      const created = await registry.create(cwd)
      return created?.id ? String(created.id) : undefined
    } catch (error) {
      log.warn(
        `bridge: workspace resolve failed for ${cwd}: ${error instanceof Error ? error.message : String(error)}`,
      )
      return undefined
    }
  }


  /**
   * Hang up: unbind the current session and return to the programmatic
   * switchboard. Shared by the qq_hangup tool and the "挂了" keyword path.
   * Returns '' — the switchboard is not a session anymore.
   */
  async function hangupToSwitchboard(source) {
    if (!state.sessionId) return ''
    await setBinding('', source, 'plugin')
    log.info?.('bridge: hung up from chat, now at the switchboard')
    return ''
  }
  return {
    ensureSession,
    isSessionBusy,
    promptSession,
    sessionRows,
    archivedSessionIds,
    sessionUsable,
    sessionExists,
    listWorkspaces,
    ensureWorkspaceId,
    hangupToSwitchboard,
  }
}
