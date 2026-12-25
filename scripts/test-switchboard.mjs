#!/usr/bin/env node
// 程序总机回归：不启动 DSH、不连 NapCat、不碰线上 state。
//   node scripts/test-switchboard.mjs
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import { mkdtemp, rm } from 'node:fs/promises'
import { DEFAULTS } from '../src/config.js'
import { createSession } from '../src/session.js'
import { createSwitchboard, parseSwitchboardInput } from '../src/switchboard.js'
import { createInbound, QQ_BRIDGE_COMMANDS } from '../src/inbound.js'
import { messageText, parseAnswer } from '../src/text.js'

const tmp = await mkdtemp(path.join(os.tmpdir(), 'qq-switchboard-test-'))
const root = path.join(tmp, 'agents')
const stubLog = { debug() {}, info() {}, warn() {}, error() {} }
let passed = 0

async function test(name, fn) {
  try {
    await fn()
    passed += 1
    console.log(`ok   ${name}`)
  } catch (error) {
    process.exitCode = 1
    console.error(`FAIL ${name}`)
    console.error(error)
  }
}

// ------------------------------------------------------------- 纯解析器 ---
await test('parse: 新开/接旧的常见说法都能认出来', () => {
  assert.deepEqual(parseSwitchboardInput('新 1'), { type: 'new', index: 1 })
  assert.deepEqual(parseSwitchboardInput('新2'), { type: 'new', index: 2 })
  assert.deepEqual(parseSwitchboardInput('新开 3'), { type: 'new', index: 3 })
  assert.deepEqual(parseSwitchboardInput('开4'), { type: 'new', index: 4 })
  assert.deepEqual(parseSwitchboardInput('在工作区 2 开'), { type: 'new', index: 2 })
  assert.deepEqual(parseSwitchboardInput('工作区1新开一个'), { type: 'new', index: 1 })
  assert.deepEqual(parseSwitchboardInput('新 Work'), { type: 'new-name', name: 'Work' })
  assert.deepEqual(parseSwitchboardInput('在 Work 那边新开一个'), { type: 'new-name', name: 'Work' })
  assert.deepEqual(parseSwitchboardInput('去 Iris 开一个'), { type: 'new-name', name: 'Iris' })
  assert.deepEqual(parseSwitchboardInput('接 2'), { type: 'bind', index: 2 })
  assert.deepEqual(parseSwitchboardInput('接2'), { type: 'bind', index: 2 })
  assert.deepEqual(parseSwitchboardInput('接旧 3'), { type: 'bind', index: 3 })
  assert.deepEqual(parseSwitchboardInput('连3'), { type: 'bind', index: 3 })
  assert.deepEqual(parseSwitchboardInput('接 会话丙'), { type: 'bind-ref', ref: '会话丙' })
  assert.deepEqual(parseSwitchboardInput('接 aaaa1111'), { type: 'bind-ref', ref: 'aaaa1111' })
  assert.deepEqual(parseSwitchboardInput('3'), { type: 'number', index: 3 })
  assert.deepEqual(parseSwitchboardInput('新开一个'), { type: 'ask-new' })
  assert.deepEqual(parseSwitchboardInput('接那个'), { type: 'ask-bind' })
  assert.deepEqual(parseSwitchboardInput('在吗'), { type: 'menu' })
  assert.deepEqual(parseSwitchboardInput('？'), { type: 'menu' })
  assert.deepEqual(parseSwitchboardInput(''), { type: 'menu' })
})

// ------------------------------------------------------------ 会话层模拟 ---
const real = { sessionId: 'session-real-0001', running: false, projections: { values: { title: '正常会话' } } }
const legacy = { sessionId: 'session-lily-0009', running: false, projections: { values: { title: 'controlV0.9' } } }

function makeSessionHarness({ saved = {}, sessions = [] } = {}) {
  const store = { ...saved }
  const map = new Map(sessions.map((s) => [String(s.sessionId), s]))
  const prompts = []
  const sent = []
  const audits = []
  const logs = []
  const state = { sessionId: undefined, ownerUin: '' }
  const log = {
    debug() {},
    info: (...a) => logs.push(['info', ...a]),
    warn: (...a) => logs.push(['warn', ...a]),
    error: (...a) => logs.push(['error', ...a]),
  }
  const ctx = {
    sessionController: {
      list: async () => ({ items: [...map.values()] }),
      state: async ({ sessionId }) => {
        if (!map.has(String(sessionId))) throw new Error('unknown session')
        return {}
      },
      prompt: async (args) => {
        prompts.push(args)
        return {}
      },
      create: async () => ({ sessionId: 'unused' }),
      rename: async () => {},
    },
    get: () => undefined,
  }
  const cfg = { ...DEFAULTS, workspacesRoot: root, dataDir: path.join(tmp, 'data') }
  const sendText = async (uin, text) => {
    sent.push({ uin: String(uin || ''), text })
    return 1
  }
  const loadState = async () => ({ ...store })
  const saveState = async (patch) => {
    Object.assign(store, patch)
  }
  const appendAudit = async (entry) => {
    audits.push(entry)
  }
  async function setBinding(nextId, source, actorId) {
    const previous = state.sessionId || ''
    state.sessionId = nextId ? String(nextId) : undefined
    Object.assign(store, { sessionId: state.sessionId || '' })
    audits.push({
      from: previous.slice(-8) || '(none)',
      to: state.sessionId ? state.sessionId.slice(-8) : '(switchboard)',
      source,
      actor: actorId,
    })
    sendText(state.ownerUin, `已切换到 ${state.sessionId ? '…' + state.sessionId.slice(-8) : '总机'}（来源：${source}）`)
  }
  const session = createSession({
    ctx,
    cfg,
    log,
    sendText,
    state,
    recordError: async () => {},
    loadState,
    saveState,
    appendAudit,
    setBinding,
  })
  return { session, state, store, map, prompts, sent, audits, logs }
}

await test('session: 旧版绑在 Lily 总机上的状态会迁移成「未接会话」', async () => {
  const h = makeSessionHarness({
    saved: { sessionId: legacy.sessionId, lilySessionId: legacy.sessionId, ownerUin: '10001' },
    sessions: [legacy],
  })
  assert.equal(await h.session.ensureSession(), '')
  assert.equal(h.store.sessionId, '')
  assert.equal(h.state.ownerUin, '10001')
  assert.deepEqual(await h.session.promptSession('hi'), { delivered: false, unbound: true })
  assert.equal(h.prompts.length, 0)
})

await test('session: 正常的旧绑定会恢复，消息照常投递', async () => {
  const h = makeSessionHarness({ saved: { sessionId: real.sessionId, ownerUin: '10001' }, sessions: [real] })
  assert.equal(await h.session.ensureSession(), real.sessionId)
  assert.equal(h.state.sessionId, real.sessionId)
  assert.deepEqual(await h.session.promptSession('hello'), { delivered: true })
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0].sessionId, real.sessionId)
  assert.ok(h.prompts[0].content.some((b) => b.type === 'text' && b.text === 'hello'))
})

await test('session: 绑定指向消失的会话时清绑定、回总机并写审计', async () => {
  const h = makeSessionHarness({ saved: { sessionId: 'session-gone-0000', ownerUin: '10001' }, sessions: [] })
  assert.equal(await h.session.ensureSession(), '')
  assert.equal(h.store.sessionId, '')
  assert.ok(h.audits.some((a) => a.source === 'auto:binding-missing' && a.to === '(switchboard)'))
  assert.deepEqual(await h.session.promptSession('hi'), { delivered: false, unbound: true })
})

await test('session: 挂了只是解绑回总机，不再创建任何会话', async () => {
  const h = makeSessionHarness({ saved: { sessionId: real.sessionId, ownerUin: '10001' }, sessions: [real] })
  await h.session.ensureSession()
  await h.session.hangupToSwitchboard('test:hangup')
  assert.equal(h.state.sessionId, undefined)
  assert.equal(h.store.sessionId, '')
  assert.ok(h.audits.some((a) => a.source === 'test:hangup' && a.to === '(switchboard)'))
  assert.ok(h.sent.some((m) => m.text.includes('总机')))
  assert.deepEqual(await h.session.promptSession('later'), { delivered: false, unbound: true })
  assert.equal(h.prompts.length, 0)
})

await test('session: 会话在绑定后被删/归档，投递前回退总机并让调用方改投', async () => {
  const h = makeSessionHarness({ saved: { sessionId: real.sessionId, ownerUin: '10001' }, sessions: [real] })
  await h.session.ensureSession()
  h.map.delete(real.sessionId)
  assert.deepEqual(await h.session.promptSession('hi'), { delivered: false, unbound: true })
  assert.equal(h.prompts.length, 0)
  assert.equal(h.state.sessionId, undefined)
  assert.equal(h.store.sessionId, '')
  assert.ok(h.sent.some((m) => m.text.includes('转回总机')))
})

// ------------------------------------------------------------ 总机模拟 ---
function makeSwitchHarness({ rows, workspaces = ['Alice', 'Bob', 'Carol'], existingIds = null } = {}) {
  const sessionRowsData = rows || [
    { sessionId: 'session-aaaa1111', short: 'aaaa1111', title: '会话甲', cwd: path.join(root, 'Alice'), running: true },
    { sessionId: 'session-bbbb2222', short: 'bbbb2222', title: '会话乙', cwd: path.join(root, 'Bob'), running: false },
    { sessionId: 'session-cccc3333', short: 'cccc3333', title: '会话丙', cwd: path.join(root, 'Carol'), running: false },
  ]
  const sessions = new Set(existingIds ?? sessionRowsData.map((r) => r.sessionId))
  const creates = []
  const renames = []
  const bindings = []
  const sent = []
  const errors = []
  const state = { sessionId: '', ownerUin: '10001' }
  const ctx = {
    sessionController: {
      create: async (opts) => {
        creates.push(opts)
        return { sessionId: `session-new-${String(creates.length).padStart(4, '0')}` }
      },
      rename: async (opts) => {
        renames.push(opts)
      },
    },
  }
  const cfg = { ...DEFAULTS, workspacesRoot: root, dataDir: path.join(tmp, 'data') }
  const switchboard = createSwitchboard({
    ctx,
    cfg,
    log: stubLog,
    state,
    setBinding: async (id, source, actor) => {
      bindings.push({ id, source, actor })
      state.sessionId = id || undefined
    },
    recordError: async (stage, error) => {
      errors.push({ stage, error })
    },
    sendText: async (uin, text) => {
      sent.push({ uin: String(uin || ''), text })
      return 1
    },
    sessionRows: async () => ({ rows: sessionRowsData, hiddenNoise: 0 }),
    listWorkspaces: async () => workspaces,
    ensureWorkspaceId: async () => undefined,
    sessionExists: async (id) => sessions.has(String(id)),
    DEFAULTS,
  })
  return { switchboard, state, creates, renames, bindings, sent, errors, sessions, root }
}

const owner = '10001'
const lastText = (h) => h.sent[h.sent.length - 1]?.text || ''

await test('switchboard: 在吗/乱说 → 报 A 工作区 + B 会话两块号', async () => {
  const h = makeSwitchHarness()
  await h.switchboard.route('在吗', owner)
  let text = lastText(h)
  assert.match(text, /A\. 新开（工作区）/)
  assert.match(text, /1 Alice · 2 Bob · 3 Carol/)
  assert.match(text, /B\. 接旧（会话）/)
  assert.match(text, /1\. 会话甲 — 运行中 · Alice · aaaa1111/)
  assert.match(text, /2\. 会话乙 — Bob · bbbb2222/)
  assert.match(text, /说「新 N」开新的，说「接 N」接旧的/)
  await h.switchboard.route('随便说句听不懂的', owner)
  assert.match(lastText(h), /A\. 新开（工作区）/)
})

await test('switchboard: 会话多于 10 个只列前 10，并提示 /会话 看全', async () => {
  const many = Array.from({ length: 12 }, (_, i) => ({
    sessionId: `session-many-${i + 1}`,
    short: `many000${i + 1}`,
    title: `会话${i + 1}`,
    cwd: path.join(root, 'Alice'),
    running: false,
  }))
  const h = makeSwitchHarness({ rows: many })
  const menu = await h.switchboard.buildMenu()
  assert.match(menu, /10\. 会话10/)
  assert.ok(!menu.includes('11. 会话11'))
  assert.match(menu, /还有 2 个，发 \/会话 看全/)
})

await test('switchboard: 新 1 → 在 Alice 建新会话并绑定', async () => {
  const h = makeSwitchHarness()
  await h.switchboard.route('新 1', owner)
  assert.equal(h.creates.length, 1)
  assert.equal(h.creates[0].cwd, path.join(root, 'Alice'))
  assert.equal(h.renames[0].title, 'Alice · QQ')
  assert.equal(h.bindings.length, 1)
  assert.equal(h.bindings[0].source, 'switchboard:new(Alice)')
  assert.equal(h.state.sessionId, 'session-new-0001')
  assert.match(lastText(h), /在 Alice 开了个新对话/)
})

await test('switchboard: 用工作区名字「在 Bob 那边新开一个」也认', async () => {
  const h = makeSwitchHarness()
  await h.switchboard.route('在 Bob 那边新开一个', owner)
  assert.equal(h.creates.length, 1)
  assert.equal(h.creates[0].cwd, path.join(root, 'Bob'))
  assert.equal(h.bindings[0].source, 'switchboard:new(Bob)')
})

await test('switchboard: 不存在的工作区给出普通错误，不建会话', async () => {
  const h = makeSwitchHarness()
  await h.switchboard.route('新 99', owner)
  assert.match(lastText(h), /没开成：没有第 99 个工作区/)
  assert.equal(h.creates.length, 0)
  await h.switchboard.route('新 不存在', owner)
  assert.match(lastText(h), /没开成：没有这个工作区：不存在/)
  assert.equal(h.creates.length, 0)
  assert.equal(h.bindings.length, 0)
})

await test('switchboard: 接 2 / 接 short / 接标题 都能接到对应会话', async () => {
  const h = makeSwitchHarness()
  await h.switchboard.route('接 2', owner)
  assert.equal(h.bindings[0].id, 'session-bbbb2222')
  assert.equal(h.bindings[0].source, 'switchboard:bind(2)')
  assert.match(lastText(h), /已接上：会话乙（Bob）/)
  await h.switchboard.route('接 cccc3333', owner)
  assert.equal(h.bindings[1].id, 'session-cccc3333')
  await h.switchboard.route('接 会话甲', owner)
  assert.equal(h.bindings[2].id, 'session-aaaa1111')
  assert.match(lastText(h), /已接上：会话甲（Alice）/)
})

await test('switchboard: 接不存在的编号/会话、会话读不到都不乱绑', async () => {
  const h = makeSwitchHarness()
  await h.switchboard.route('接 9', owner)
  assert.match(lastText(h), /会话列表里没有第 9 条/)
  assert.equal(h.bindings.length, 0)
  await h.switchboard.route('接 幽灵会话', owner)
  assert.match(lastText(h), /没找到那个会话：幽灵会话/)
  assert.equal(h.bindings.length, 0)
  const h2 = makeSwitchHarness({ existingIds: [] })
  await h2.switchboard.route('接 1', owner)
  assert.match(lastText(h2), /没接上：会话读不到/)
  assert.equal(h2.bindings.length, 0)
})

await test('switchboard: 只发数字先问「新还是接」，不猜', async () => {
  const h = makeSwitchHarness()
  await h.switchboard.route('3', owner)
  assert.match(lastText(h), /3 是新开还是接旧的？/)
  assert.match(lastText(h), /新 3 = 在工作区 3 新开/)
  assert.match(lastText(h), /接 3 = 接已有的第 3 个会话/)
  assert.equal(h.creates.length, 0)
  assert.equal(h.bindings.length, 0)
})

await test('switchboard: 只问「新开一个」「接那个」时给对应的提示', async () => {
  const h = makeSwitchHarness()
  await h.switchboard.route('新开一个', owner)
  assert.match(lastText(h), /要新开在哪个工作区？/)
  assert.match(lastText(h), /1 Alice · 2 Bob · 3 Carol/)
  await h.switchboard.route('接那个', owner)
  assert.match(lastText(h), /要接哪个旧会话？先发 \/会话 看编号，再回「接 N」/)
  assert.equal(h.creates.length, 0)
  assert.equal(h.bindings.length, 0)
})

// ---------------------------------------------------- 入站接线（无 DSH） ---
function makeInboundHarness({ state: initialState = {}, promptResult = { delivered: true } } = {}) {
  const sent = []
  const prompts = []
  const switchCalls = []
  const cancelCalls = []
  const hangCalls = []
  const state = { sessionId: '', ownerUin: owner, atDesk: false, busyMode: 'queue', ...initialState }
  const inbound = createInbound({
    cfg: { ...DEFAULTS, dataDir: tmp },
    allowed: new Set([owner]),
    log: stubLog,
    state,
    sendText: async (uin, text) => {
      sent.push({ uin: String(uin || ''), text })
      return 1
    },
    saveState: async () => {},
    parseAnswer,
    messageText,
    recordError: async () => {},
    DEFAULTS,
    handleGroupEvent: async () => {},
    importStickers: async () => ({ added: [], dup: 0, tooBig: 0, bad: 0 }),
    groupReplyCommandReply: async () => '',
    groupModelCommandReply: async () => '',
    groupCfg: DEFAULTS.group,
    promptSession: async (text, options) => {
      prompts.push({ text, options })
      return promptResult
    },
    ensureSession: async () => state.sessionId || '',
    hangupToSwitchboard: async (source) => {
      hangCalls.push(source)
      state.sessionId = ''
      return ''
    },
    handleSwitchboard: async (text, uin) => {
      switchCalls.push({ text, uin: String(uin) })
    },
    imagePart: async () => undefined,
    receiveFile: async () => ({ ok: false, reason: 'not used' }),
    saveImageToInbox: async () => false,
    transcribeVoice: async () => '',
    expandForward: async () => '',
    activitySnapshot: async () => '',
    modelCommandReply: async () => '模型回复',
    prompts: { hasApproval: () => false, hasQuestion: () => false },
    expectReply: () => {},
    cancelExpectReply: () => {
      cancelCalls.push(true)
    },
    statusPayload: async () => ({}),
    statusText: () => '',
    sessionRows: async () => ({ rows: [], hiddenNoise: 0 }),
    emitCommand: () => {},
  })
  return { inbound, state, sent, prompts, switchCalls, cancelCalls, hangCalls }
}

const privateEvent = (text) => ({
  post_type: 'message',
  message_type: 'private',
  sub_type: 'friend',
  self_id: 10002,
  user_id: 10001,
  raw_message: text,
  message: [{ type: 'text', data: { text } }],
  sender: { user_id: 10001, nickname: 'owner' },
})

await test('/指令：命令清单直接回，不进会话、不进总机菜单', async () => {
  const h = makeInboundHarness()
  assert.ok(QQ_BRIDGE_COMMANDS.length <= 600, '清单应能一条 QQ 发完')
  for (const word of ['/指令', '／指令', '/命令', '/帮助', '/help', '/?']) {
    await h.inbound.handleEvent(privateEvent(word))
  }
  assert.equal(h.sent.length, 6)
  assert.ok(h.sent.every((m) => m.text === QQ_BRIDGE_COMMANDS))
  assert.match(QQ_BRIDGE_COMMANDS, /\/状态/)
  assert.match(QQ_BRIDGE_COMMANDS, /新 N/)
  assert.match(QQ_BRIDGE_COMMANDS, /接 N/)
  assert.match(QQ_BRIDGE_COMMANDS, /\/插队 \/排队/)
  assert.match(QQ_BRIDGE_COMMANDS, /\/指令 — 这份清单/)
  assert.equal(h.prompts.length, 0)
  assert.equal(h.switchCalls.length, 0)
})

await test('无绑定：普通消息交给程序总机，不调 promptSession；有绑定仍进会话', async () => {
  const h = makeInboundHarness()
  await h.inbound.handleEvent(privateEvent('在吗'))
  assert.deepEqual(h.switchCalls, [{ text: '在吗', uin: owner }])
  assert.equal(h.prompts.length, 0)

  h.state.sessionId = 'session-real-0001'
  await h.inbound.handleEvent(privateEvent('你好'))
  assert.equal(h.prompts.length, 1)
  assert.equal(h.prompts[0].text, '你好')
  assert.equal(h.switchCalls.length, 1)
})

await test('挂了：绑定时清绑定并回「回到总机」；已在总机只提醒', async () => {
  const h = makeInboundHarness({ state: { sessionId: 'session-real-0001' } })
  await h.inbound.handleEvent(privateEvent('挂了'))
  assert.equal(h.hangCalls.length, 1)
  assert.equal(h.state.sessionId, '')
  assert.match(h.sent[h.sent.length - 1].text, /挂了，回到总机/)

  await h.inbound.handleEvent(privateEvent('挂了'))
  assert.equal(h.hangCalls.length, 2)
  assert.match(h.sent[h.sent.length - 1].text, /现在就在总机，没接会话/)
})

await test('投递前会话刚好没了：取消回传标记，同一条改投程序总机', async () => {
  const h = makeInboundHarness({
    state: { sessionId: 'session-real-0001' },
    promptResult: { delivered: false, unbound: true },
  })
  await h.inbound.handleEvent(privateEvent('接 1'))
  assert.equal(h.cancelCalls.length, 1)
  assert.deepEqual(h.switchCalls, [{ text: '接 1', uin: owner }])
})

await rm(tmp, { recursive: true, force: true })

if (process.exitCode) {
  console.error(`\n${passed} passed, some failed`)
  process.exit(process.exitCode)
} else {
  console.log(`\nall ${passed} switchboard tests passed`)
}
