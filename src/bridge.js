// QQ bridge for DeepSeek Harness — drive this session from a QQ private chat.
//
// Transport is plain HTTP in both directions, so the plugin needs no WebSocket
// client and no npm dependency outside Node's standard library:
//
//   outbound  POST {napcatUrl}/send_private_msg | upload_private_file | ...
//   inbound   this plugin listens on 127.0.0.1:{listenPort}; NapCat's HTTP 上报
//             (post_url) must point at http://127.0.0.1:{listenPort}/
//
// A QQ message becomes a prompt on one bound session; the session's assistant
// text for that turn is sent back to the chat that asked. Only `allowUins` may
// talk to it — anyone else is dropped silently.
//
// Agent tools registered here:
//   qq_send_file     send one local file (the file stays on this computer)
//   qq_status        report bridge health for debugging
//   qq_activity      what every session is doing right now (same as /任务 on QQ)
// Text is NOT a tool any more: a QQ-bound turn mirrors its reply back on its
// own, so a send-text tool only produced duplicates (removed 2026-11-25).
//
// Chat-side control words, answered by the bridge without waking a session:
// /任务 (or /进度, /jobs) — per-session snapshot: running turns, background
// jobs, todo progress; /日程 — the coming week from the desktop todo app;
// /待办 — the todo list; /多条开始 … /结束 — collect several messages and
// deliver them once; 挂了 — reconnect the switchboard.
//
// Approval requests raised by the bound session are forwarded to the chat; a
// reply of 允许/拒绝 (or yes/no) settles them.
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { DEFAULTS, resolveConfig } from './config.js'
import { getJson, postJson } from './http.js'
import { createNapcat } from './napcat.js'
import { createMedia } from './media.js'
import { createGroup } from './group.js'
import { createActivity } from './activity.js'
import { createPrompts } from './prompts.js'
import { createTools } from './tools.js'
import { createReplies } from './replies.js'
import { createSelfSent } from './selfsent.js'
import { createCommand } from './command.js'
import { createModelPicker } from './model.js'
import { createStateStore } from './state.js'
import { createSession } from './session.js'
import { createInbound } from './inbound.js'
import { createLogger } from './log.js'
import { messageText, parseAnswer, plainText, splitText } from './text.js'
import { sleep } from './util.js'

export const name = 'dshQq'
export const inject = ['tools', 'sessionController', 'workingDirectory', 'commands']

// 默认值 / 纯函数 / HTTP 已抽到 src/config.js、src/text.js、src/http.js。

export function apply(ctx, config) {
  const { cfg, allowed, maxChars, stateFile } = resolveConfig(config)
  const log = createLogger(ctx, cfg)

  // 出站客户端（src/napcat.js）：发文字/文件/图、截屏都走它。
  // ownerUin 和 lastSend 留在本文件，因为好几个分区都要读写它们。
  const napcat = createNapcat({
    url: cfg.napcatUrl,
    accessToken: cfg.accessToken,
    dataDir: cfg.dataDir,
    maxChars,
    log,
    getOwnerUin: () => ownerUin,
    onSent: (info) => {
      lastSend = info
      // 真发出去一条消息，才算「上线」的实证（自检消息和普通回复都走这里）。
      verifiedAt = info?.at || Date.now()
      verifiedVia = 'message'
    },
  })
  const { callApi, sendText, sendFile } = napcat

  let sessionId
  let lilySessionId
  let ownerUin = ''
  // 「人现在在不在电脑前」：true = 他能点确认/看屏幕，会话别再按"他在手机上"来
  // 安排步骤；false = 按 QQ 那头的人处理。由 inbound 的说法和 QQ 消息共同维护，
  // 存进 state.json，换绑定/重启都不丢。
  let atDesk = false
  // busy 时候新来的 QQ 消息默认怎么处理：'queue' 等这轮跑完 / 'steer' 直接插给模型。
  // /插队 /排队 切换，存在 state.json。
  let busyMode = 'queue'
  // 最近一次成功发送：掉线时写进错误里，方便判断是不是长消息把它弄死的。
  let lastSend = null
  // 上线自检：get_login_info 只说明登录态在；真正发得出一条消息才算上线。
  // selfCheck 是最近一次主动自检的结果；verifiedAt 是最近一次成功发出消息的时间
  // （自检或任何回复都算）。掉线时清掉，重连后重新自检。
  let selfCheck = { ok: null, at: 0, error: '' }
  let selfCheckBusy = false
  let verifiedAt = 0
  let verifiedVia = ''
  // 批量收图模式：开着的时候图片只进 inbox，不进会话、不逐张回复。
  // "He is on his phone" note: at most once per hour per bound session.
  let remoteHintSession = ''
  let remoteHintAt = 0
  let started = false

  // --------------------------------------------- 状态与绑定（src/state.js）---
  // 三个可变状态留在桥里，state.js 通过访问器读写，避免两边各存一份。
  const qqState = {
    get sessionId() {
      return sessionId
    },
    set sessionId(value) {
      sessionId = value
    },
    get lilySessionId() {
      return lilySessionId
    },
    set lilySessionId(value) {
      lilySessionId = value
    },
    get ownerUin() {
      return ownerUin
    },
    set ownerUin(value) {
      ownerUin = value
    },
    get atDesk() {
      return atDesk
    },
    set atDesk(value) {
      atDesk = Boolean(value)
    },
    get busyMode() {
      return busyMode
    },
    set busyMode(value) {
      busyMode = value === 'steer' ? 'steer' : 'queue'
    },
  }

  const {
    loadState,
    saveState,
    appendAudit,
    setBinding,
    mayRebind,
    mayEmit,
    EMIT_DENIED,
    REBIND_DENIED,
    lilyTitle,
    ensureLilyTitle,
    nextLilyGeneration,
  } = createStateStore({
    ctx,
    cfg,
    log,
    sendText,
    stateFile,
    DEFAULTS,
    state: qqState,
    recordError,
    // 这三个属于 src/session.js，而会话层又依赖这里的 loadState/setBinding，
    // 所以用惰性包装穿过去，避免构造期撞上 TDZ。
    archivedSessionIds: (...args) => archivedSessionIds(...args),
    sessionRows: (...args) => sessionRows(...args),
    ensureWorkspaceId: (...args) => ensureWorkspaceId(...args),
  })


  // ------------------------------------------------------------- session ---

  /** Persist the last failure so it is readable without attaching a debugger. */
  async function recordError(stage, error) {
    try {
      await mkdir(cfg.dataDir, { recursive: true })
      await writeFile(
        path.join(cfg.dataDir, 'last-error.txt'),
        `${new Date().toISOString()} [${stage}]\n${error?.stack || String(error)}\n`,
        'utf8',
      )
    } catch {
      /* diagnostics only */
    }
  }

  // ------------------------------------------- 会话/接线（src/session.js）---
  const {
    ensureSession,
    isSessionBusy,
    promptSession,
    sessionRows,
    archivedSessionIds,
    sessionUsable,
    sessionExists,
    openFreshSwitchboard,
    rebindToSwitchboard,
    listWorkspaces,
    ensureWorkspaceId,
    hangupToSwitchboard,
    sweepOldSwitchboards,
  } = createSession({
    ctx,
    cfg,
    log,
    sendText,
    state: qqState,
    recordError,
    loadState,
    saveState,
    appendAudit,
    setBinding,
    lilyTitle,
    nextLilyGeneration,
  })


  // --------------------------------------------------------------- groups ---

  const groupCfg = { ...DEFAULTS.group, ...(cfg.group || {}) }

  const media = createMedia({ callApi, log, cfg, groupCfg, recordError })
  const {
    pieceLabel,
    sniffImageExt,
    harvestSticker,
    expandForward,
    transcribeVoice,
    saveImageToInbox,
    imagePart,
    receiveFile,
  } = media
  // ------------------------------------- 群聊（src/group.js）---
  const group = createGroup({
    cfg,
    groupCfg,
    log,
    callApi,
    postJson,
    getJson,
    sleep,
    recordError,
    media,
    plainText,
    splitText,
    messageText,
  })
  const { handleGroupEvent, groupModelCommandReply, groupReplyCommandReply, importStickers } = group



  // ------------------------------------------- 模型切换（src/model.js）---
  const { modelCommandReply, watchLocalContext } = createModelPicker({
    ctx,
    log,
    groupCfg,
    DEFAULTS,
    getJson,
    sendText,
    getOwnerUin: () => ownerUin,
    ensureSession,
  })



  // -------------------------------------------------------------- inbound ---


  // ------------------------------- activity（src/activity.js）---
  const { activitySnapshot } = createActivity({ ctx, sessionRows })

  // -------------------------- 日程/待办（已拆成独立插件）---
  // /日程、/待办 现在由可选的 @nyxfold/dsh-qq-schedule 接管：主包把认不出来的
  // /命令 用 ctx.emit('qq/command') 广播出去（见 createInbound 的 emitCommand）。

  // ---------------------------------- 审批/提问（src/prompts.js）---
  const prompts = createPrompts({
    ctx,
    log,
    sendText,
    getSessionId: () => sessionId,
    getOwnerUin: () => ownerUin,
    parseAnswer,
    cfg,
  })

  // -------------------------------------------- 入站分发（src/inbound.js）---
  /**
   * 上线自检：往主人 QQ 真发一条消息。sendText 成功才返回，所以只要它
   * resolve，onSent 就已把 verifiedAt 更新——这就是「发出消息才算上线」。
   */
  async function runSelfCheck() {
    if (selfCheckBusy) return
    selfCheckBusy = true
    try {
      const owner = String(ownerUin || '').trim()
      if (!owner) {
        selfCheck = { ok: false, at: Date.now(), error: '还不知道主人的 QQ 号' }
        return
      }
      await sendText(owner, String(cfg.selfCheckText || DEFAULTS.selfCheckText))
      verifiedVia = 'selfcheck'
      selfCheck = { ok: true, at: Date.now(), error: '' }
      log.info?.(`bridge: 上线自检通过，自检消息已发到 ${owner}`)
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      selfCheck = { ok: false, at: Date.now(), error: detail }
      log.warn?.(`bridge: 上线自检没通过：${detail}`)
      recordError('selfcheck', error).catch(() => {})
    } finally {
      selfCheckBusy = false
    }
  }

  // 桥状态：qq_status 工具和 QQ 上的 /状态 共用同一份数据。
  async function statusPayload() {
    let napcat = '连不上'
    let napcatReachable = false
    try {
      const info = await callApi('get_login_info', {})
      napcat = info?.nickname ? `在线：${info.nickname}（${info.user_id}）` : '在线'
      napcatReachable = true
    } catch (error) {
      napcat = error instanceof Error ? error.message : String(error)
    }
    // 「登录着」不等于「上线」：只有成功发出过消息（verifiedAt > 0）才算上线。
    const online = napcatReachable && verifiedAt > 0
    return {
      ok: online,
      online,
      napcat,
      napcatReachable,
      selfCheck: {
        ok: selfCheck.ok,
        at: selfCheck.at ? new Date(selfCheck.at).toISOString() : '',
        error: selfCheck.error || '',
      },
      lastVerifiedAt: verifiedAt ? new Date(verifiedAt).toISOString() : '',
      verifiedVia,
      sessionId: sessionId ?? '',
      ownerUin,
      allowed: [...allowed],
      listening: Boolean(isListening()),
      atDesk,
      busyMode,
    }
  }

  function clockLabel(iso) {
    if (!iso) return ''
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    return d.toLocaleTimeString('zh-CN', { hour12: false })
  }

  function statusText(value) {
    const v = value || {}
    const check = v.selfCheck || {}
    let selfCheckLine = '等待自检（还没成功发出过消息，不算上线）'
    if (v.napcatReachable === false) selfCheckLine = '未上线（NapCat 连不上）'
    else if (v.online) {
      selfCheckLine = `通过 · ${clockLabel(v.lastVerifiedAt)} 消息已发出${
        v.verifiedVia === 'selfcheck' ? '（自检）' : ''
      }`
    } else if (check.ok === false) {
      selfCheckLine = `未通过 · ${clockLabel(check.at)} ${check.error || '消息没发出去'}`
    }
    return (
      `NapCat：${v.napcat}\n` +
      `上线自检：${selfCheckLine}\n` +
      `绑定会话：${v.sessionId ? '…' + String(v.sessionId).slice(-8) : '（还没有）'}\n` +
      `最近发消息的号：${v.ownerUin || '（还没有）'}\n` +
      `白名单：${(v.allowed || []).join(', ') || '（空，谁都不能用）'}\n` +
      `在电脑前：${v.atDesk ? '是' : '否（按手机处理）'}\n` +
      `忙时投递：${v.busyMode === 'steer' ? '插队' : '排队'}\n` +
      `本机监听：${v.listening ? '在' : '没起来'}`
    )
  }

  const inbound = createInbound({
    cfg,
    allowed,
    log,
    state: qqState,
    sendText,
    saveState,
    parseAnswer,
    messageText,
    recordError,
    DEFAULTS,
    // 下面这些在别处创建（或由别的模块导出），用惰性包装避开构造期的 TDZ。
    statusPayload: (...args) => statusPayload(...args),
    statusText: (...args) => statusText(...args),
    sessionRows: (...args) => sessionRows(...args),
    handleGroupEvent: (...args) => handleGroupEvent(...args),
    importStickers: (...args) => importStickers(...args),
    groupReplyCommandReply: (...args) => groupReplyCommandReply(...args),
    groupModelCommandReply: (...args) => groupModelCommandReply(...args),
    groupCfg,
    promptSession: (...args) => promptSession(...args),
    hangupToSwitchboard: (...args) => hangupToSwitchboard(...args),
    imagePart: (...args) => imagePart(...args),
    receiveFile: (...args) => receiveFile(...args),
    saveImageToInbox: (...args) => saveImageToInbox(...args),
    transcribeVoice: (...args) => transcribeVoice(...args),
    expandForward: (...args) => expandForward(...args),
    activitySnapshot,
    // 扩展命令总线：装了 @nyxfold/dsh-qq-schedule 之类的话，由它接管 /日程 /待办。
    emitCommand: (payload) => ctx.emit?.('qq/command', payload),
    modelCommandReply: (...args) => modelCommandReply(...args),
    prompts,
    expectReply: () => replies.expectReply(),
  })
  const { handleEvent, startInbound, stopInbound, isListening } = inbound


  // ------------------------------------------------------------- replies ---
  // ------------------------------------------- 回复回传（src/replies.js）---
  // selfSent：这一轮 agent 是否已经用 qq_send_message / qq_send_file 自己发过。
  // 发过就不再回传，否则用户会收到两遍（2026-11-25 用户报的重复问题）。
  const selfSent = createSelfSent()

  const replies = createReplies({
    ctx,
    log,
    sendText,
    getSessionId: () => sessionId,
    getOwnerUin: () => ownerUin,
    watchLocalContext,
    selfSent,
  })

  // ------------------------------------------------ /qq 命令（src/command.js）---
  createCommand({
    ctx,
    cfg,
    allowed,
    getSessionId: () => sessionId,
    getOwnerUin: () => ownerUin,
    setBinding,
    activitySnapshot,
  })


  // ---------------------------------------------------------------- tools ---

  // ---------------------------------------------------------------- tools ---

  const text = (value) => [{ type: 'text', text: value }]

  createTools({
    ctx,
    cfg,
    allowed,
    sendText,
    sendFile,
    callApi,
    activitySnapshot,
    sessionRows,
    getOwnerUin: () => ownerUin,
    getSessionId: () => sessionId,
    setLilySessionId: (id) => {
      lilySessionId = id
    },
    isListening,
    mayEmit,
    EMIT_DENIED,
    mayRebind,
    REBIND_DENIED,
    listWorkspaces,
    ensureWorkspaceId,
    setBinding,
    sessionExists,
    hangupToSwitchboard,
    nextLilyGeneration,
    lilyTitle,
    saveState,
    recordError,
    DEFAULTS,
    markSelfSent: () => selfSent.mark(),
    // QQ 发起的回合：文字由桥回传，模型不该再用 qq_send_message 发一遍。
    isQqTurn: () => replies.expecting(),
    statusPayload,
    statusText,
  })


  // -------------------------------------------------------------- startup ---

  // NapCat can drop the QQ session on its own (risk control, network). Nobody
  // notices until a message goes unanswered, so poll and record the outage.
  let healthFails = 0
  let lastHealthyAt = Date.now()

  async function healthCheck() {
    try {
      await callApi('get_login_info', {}, 8000)
      if (healthFails > 0) {
        log.info?.(`bridge: napcat back online after ${healthFails} failed checks`)
      }
      healthFails = 0
      lastHealthyAt = Date.now()
      // 登得进去不等于发得出去：上线要由一条真发出去的消息证明。
      if (!verifiedAt) await runSelfCheck()
    } catch (error) {
      healthFails += 1
      // 掉线就撤销「上线」判定，等重连后重新自检。
      if (healthFails === 1) {
        verifiedAt = 0
        verifiedVia = ''
        selfCheck = { ok: null, at: 0, error: '' }
      }
      // First failure and then every 15 minutes, so the log stays readable.
      if (healthFails === 1 || healthFails % 15 === 0) {
        log.warn(
          `bridge: napcat unreachable (${healthFails} consecutive): ${
            error instanceof Error ? error.message : String(error)
          }`,
        )
      }
      if (healthFails === 1) {
        const ctxLine = lastSend
          ? `（最后一次成功发送：${new Date(lastSend.at).toLocaleTimeString('zh-CN')}，${lastSend.chars} 字 / ${lastSend.chunks} 段）`
          : '（本次启动以来没有成功发送过）'
        recordError('napcat.offline', new Error(`${error instanceof Error ? error.message : String(error)} ${ctxLine}`)).catch(() => {})
      }
    }
  }

  ctx.effect(() => {
    // 启动后尽快自检（他晚上回来打开 DSH 就会收到这条），之后每分钟查一次。
    const first = setTimeout(() => {
      healthCheck().catch(() => {})
    }, 1500)
    const timer = setInterval(() => {
      healthCheck().catch(() => {})
    }, 60_000)
    return () => {
      clearTimeout(first)
      clearInterval(timer)
    }
  }, 'qq.health')

  ctx.effect(() => {
    startInbound()
    // 恢复「人在不在电脑前」：重启后不该忘了他是坐在桌前还是在手机上。
    loadState()
      .then((saved) => {
        if (typeof saved?.atDesk === 'boolean') atDesk = saved.atDesk
        if (saved?.busyMode === 'steer' || saved?.busyMode === 'queue') busyMode = saved.busyMode
        // 自检需要主人 QQ 号；先恢复它，别等 ensureSession 那一串查询。
        if (saved?.ownerUin) ownerUin = String(saved.ownerUin)
      })
      .catch(() => {})
    ensureSession()
      .then(() => ensureLilyTitle())
      .then(() => sweepOldSwitchboards())
      .catch((error) => {
        log.warn(`bridge: 启动清理失败：${error instanceof Error ? error.message : String(error)}`)
      })
    // 之后每 6 小时扫一次（只归档，不删除）
    const sweepTimer = setInterval(() => {
      sweepOldSwitchboards().catch(() => {})
    }, 6 * 60 * 60 * 1000)
    return () => {
      clearInterval(sweepTimer)
      stopInbound()
      prompts.cancelAll()
      replies.clear()
    }
  }, 'qq.bridge')
}
