#!/usr/bin/env node
// 回归：QQ 文件消息落盘 + prompt 注入本地路径 + 失败回执。
// 不启动 DSH、不连 NapCat：用一个临时源文件冒充 NapCat get_file 的结果。
//   node scripts/test-file-intake.mjs
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DEFAULTS } from '../src/config.js'
import { createMedia } from '../src/media.js'
import { createInbound } from '../src/inbound.js'
import { messageText } from '../src/text.js'

const tmp = await mkdtemp(path.join(os.tmpdir(), 'qq-file-test-'))
const logs = []
const log = {
  debug: (...a) => logs.push(['debug', ...a]),
  info: (...a) => logs.push(['info', ...a]),
  warn: (...a) => logs.push(['warn', ...a]),
  error: (...a) => logs.push(['error', ...a]),
}
const noop = async () => {}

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

// ---------------------------------------------------------------- fixtures ---
const srcDir = path.join(tmp, 'napcat-temp')
await import('node:fs/promises').then((fs) => fs.mkdir(srcDir, { recursive: true }))
const srcFile = path.join(srcDir, '示例文档.docx')
// 19264 bytes of recognisable content (starts like a zip: docx is a zip).
const payload = Buffer.alloc(19264, 0x41)
Buffer.from('PK\x03\x04', 'latin1').copy(payload, 0)
await writeFile(srcFile, payload)

const cfgBase = { ...DEFAULTS, dataDir: path.join(tmp, 'data') }
const mediaCfg = { ...cfgBase, fileTimeoutMs: 5000, maxFileBytes: 50 * 1024 * 1024 }
const calls = []
const mediaOk = createMedia({
  callApi: async (action, params) => {
    calls.push({ action, params })
    if (action === 'get_file' && String(params.file).includes('file-id-ok')) {
      return {
        file: srcFile,
        file_name: path.basename(srcFile),
        file_size: '19264',
      }
    }
    throw new Error('NapCat get_file: retcode 1200 文件已过期')
  },
  log,
  cfg: mediaCfg,
  groupCfg: DEFAULTS.group,
  recordError: noop,
})

// ------------------------------------------------------------------ media ---
await test('receiveFile copies into dest dir, sanitizes the name, verifies size', async () => {
  const dest = path.join(tmp, 'work', 'inbox', 'qq_files')
  const r = await mediaOk.receiveFile(
    { type: 'file', data: { file: '示例文档.docx', file_id: 'file-id-ok', file_size: '19264' } },
    dest,
  )
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.size, 19264)
  assert.equal(path.dirname(r.path), dest)
  assert.equal(path.basename(r.path), path.basename(srcFile))
  assert.equal((await stat(r.path)).size, 19264)
  assert.deepEqual(await readFile(r.path), payload)
  assert.equal(calls[0].action, 'get_file')
  assert.equal(calls[0].params.file, 'file-id-ok')
  assert.ok(logs.some(([, msg]) => String(msg).includes('QQ file received')))
})

await test('a second copy with the same name gets a suffix instead of clobbering', async () => {
  const dest = path.join(tmp, 'work', 'inbox', 'qq_files')
  const r = await mediaOk.receiveFile(
    { type: 'file', data: { file: '示例文档.docx', file_id: 'file-id-ok' } },
    dest,
  )
  assert.equal(r.ok, true)
  assert.match(path.basename(r.path), / \(2\)\.docx$/)
})

await test('unsafe names are flattened to one safe path component', async () => {
  const cases = [
    ['..\\..\\evil\\名字.docx', '名字.docx'],
    ['a/b/c.pdf', 'c.pdf'],
    ['CON.docx', '_CON.docx'],
    ['bad<>:"|?*.txt', 'bad_______.txt'],
    ['trailing. . .', 'trailing'],
    ['', 'qq-file-'],
  ]
  for (const [input, prefix] of cases) {
    const name = mediaOk.safeFileName(input)
    assert.ok(!/[\\/]/.test(name), `${input} → ${name} still has a separator`)
    assert.notEqual(name, '..')
    assert.notEqual(name, '.')
    if (prefix.endsWith('-')) assert.ok(name.startsWith(prefix), `${input} → ${name}`)
    else assert.equal(name, prefix, `${input} → ${name}`)
  }
  assert.ok(mediaOk.safeFileName('x'.repeat(400) + '.docx').length <= 150)
})

await test('missing/expired file returns a readable failure instead of throwing', async () => {
  const r = await mediaOk.receiveFile(
    { type: 'file', data: { file: 'old.docx', file_id: 'file-id-expired' } },
    path.join(tmp, 'work', 'inbox', 'qq_files'),
  )
  assert.equal(r.ok, false)
  assert.ok(r.reason.includes('过期') || r.reason.includes('拿不到'))
})

await test('a file above maxFileBytes is refused', async () => {
  const small = { ...mediaCfg, maxFileBytes: 100 }
  const m = createMedia({
    callApi: async () => ({ file: srcFile, file_name: path.basename(srcFile) }),
    log,
    cfg: small,
    groupCfg: DEFAULTS.group,
    recordError: noop,
  })
  const r = await m.receiveFile(
    { type: 'file', data: { file: 'big.docx', file_id: 'file-id-ok' } },
    path.join(tmp, 'work', 'inbox', 'qq_files'),
  )
  assert.equal(r.ok, false)
  assert.match(r.reason, /太大/)
})

// ----------------------------------------------------------------- inbound ---
function makeInbound({ receive, sessionCwd = 'C:\\work\\demo' }) {
  const sent = []
  const prompts = []
  let receiveCalls = 0
  const inbound = createInbound({
    cfg: { ...cfgBase, listenPort: 6798 },
    allowed: new Set(['1000000001']),
    log,
    state: { sessionId: 'session-00000000abcdef12', ownerUin: '1000000001', atDesk: false, busyMode: 'queue' },
    sendText: async (uin, text) => {
      sent.push({ uin, text })
      return 1
    },
    saveState: noop,
    parseAnswer: () => undefined,
    messageText,
    recordError: noop,
    DEFAULTS,
    handleGroupEvent: noop,
    importStickers: noop,
    groupReplyCommandReply: noop,
    groupModelCommandReply: noop,
    groupCfg: DEFAULTS.group,
    promptSession: async (text, options) => {
      prompts.push({ text, options })
    },
    hangupToSwitchboard: noop,
    imagePart: async () => undefined,
    receiveFile: async (seg, destDir) => {
      receiveCalls += 1
      return receive(seg, destDir)
    },
    saveImageToInbox: async () => false,
    transcribeVoice: async () => '',
    expandForward: async () => '',
    activitySnapshot: async () => '',
    modelCommandReply: async () => '',
    prompts: { hasApproval: () => false, hasQuestion: () => false },
    expectReply: () => {},
    statusPayload: async () => ({}),
    statusText: () => '',
    sessionRows: async () => ({
      rows: [{ sessionId: 'session-00000000abcdef12', cwd: sessionCwd, bound: true }],
      hiddenNoise: 0,
    }),
    emitCommand: () => {},
  })
  return { inbound, sent, prompts, get receiveCalls() { return receiveCalls } }
}

const fileEvent = (extra = {}) => ({
  post_type: 'message',
  message_type: 'private',
  sub_type: 'friend',
  self_id: 1000000002,
  user_id: 1000000001,
  message: [{ type: 'file', data: { file: '示例文档.docx', file_id: 'file-id-ok', file_size: '19264' } }],
  raw_message:
    '[CQ:file,file=示例文档.docx,file_id=file-id-ok,file_size=19264]',
  ...extra,
})

const savedPath = 'C:\\work\\demo\\inbox\\qq_files\\示例文档.docx'

await test('file message lands in the bound workspace and its path reaches promptSession', async () => {
  const h = makeInbound({
    receive: async (seg, destDir) => {
      assert.equal(destDir, 'C:\\work\\demo\\inbox\\qq_files')
      return { ok: true, name: path.basename(srcFile), path: savedPath, size: 19264 }
    },
  })
  await h.inbound.handleEvent(fileEvent())
  assert.equal(h.prompts.length, 1)
  const prompt = h.prompts[0].text
  assert.ok(prompt.includes(savedPath), prompt)
  assert.ok(prompt.includes('19264'))
  assert.ok(!prompt.includes('CQ:file'), 'raw CQ placeholder must not reach the model')
  assert.equal(h.sent.length, 0, JSON.stringify(h.sent))
})

await test('caption text + file keeps the caption and appends the path note', async () => {
  const h = makeInbound({
    receive: async () => ({ ok: true, name: path.basename(srcFile), path: savedPath, size: 19264 }),
  })
  await h.inbound.handleEvent({
    ...fileEvent(),
    message: [
      { type: 'text', data: { text: '帮我看看这个文件' } },
      { type: 'file', data: { file: '示例文档.docx', file_id: 'file-id-ok' } },
    ],
  })
  assert.equal(h.prompts.length, 1)
  assert.ok(h.prompts[0].text.startsWith('帮我看看这个文件'))
  assert.ok(h.prompts[0].text.includes(savedPath))
})

await test('string-form CQ:file is parsed too', async () => {
  const h = makeInbound({
    receive: async () => ({ ok: true, name: path.basename(srcFile), path: savedPath, size: 19264 }),
  })
  const cq = '[CQ:file,file=示例文档.docx,file_id=file-id-ok,file_size=19264]'
  await h.inbound.handleEvent({
    post_type: 'message',
    message_type: 'private',
    user_id: 1000000001,
    message: cq,
    raw_message: cq,
  })
  assert.equal(h.prompts.length, 1)
  assert.ok(h.prompts[0].text.includes(savedPath))
})

await test('failed intake replies in plain words and does not feed the CQ placeholder to the model', async () => {
  const h = makeInbound({
    receive: async () => ({ ok: false, name: 'old.docx', reason: '文件不存在或已过期' }),
  })
  await h.inbound.handleEvent(fileEvent())
  assert.equal(h.prompts.length, 0)
  assert.equal(h.sent.length, 1)
  assert.match(h.sent[0].text, /文件暂无法接收/)
  assert.match(h.sent[0].text, /图片或文本/)
  assert.match(h.sent[0].text, /已过期/)
})

await test('no session cwd falls back to the bridge data dir', async () => {
  const h = makeInbound({ sessionCwd: '', receive: async (seg, destDir) => {
    assert.equal(destDir, path.join(cfgBase.dataDir, 'inbox', 'qq_files'))
    return { ok: true, name: 'a.docx', path: path.join(destDir, 'a.docx'), size: 10 }
  } })
  await h.inbound.handleEvent(fileEvent())
  assert.equal(h.prompts.length, 1)
})

await rm(tmp, { recursive: true, force: true })
if (process.exitCode) {
  console.error(`\n${passed} passed, some failed`)
  process.exit(process.exitCode)
} else {
  console.log(`\nall ${passed} file-intake tests passed`)
}
