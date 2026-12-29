import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { WeixinBridgeService } from './bridge'
import { DEFAULT_SESSION_POLICY as defaults } from './protocol'
import { parseSessionCommand } from './routing'
import { planSession, rotationReason, type ChatRow } from './sessions'
import { StateStore } from './state'

test('idle, daily local boundary and cap rotate on the next message; disabled rules stay off', () => {
  const four = new Date(2026, 11, 29, 4, 0).getTime()
  const last = { lastSent: four - 1, count: 29 }
  assert.equal(rotationReason(last, defaults, four - 1), '')
  assert.match(rotationReason(last, defaults, four), /每日/)
  assert.equal(rotationReason({ ...last, lastSent: four }, defaults, four), '')
  assert.match(rotationReason({ ...last, count: 30 }, defaults, four - 1), /上限/)
  const noon = { lastSent: four + 8 * 3600000, count: 1 }
  assert.equal(rotationReason(noon, defaults, noon.lastSent + 3599999), '')
  assert.match(rotationReason(noon, defaults, noon.lastSent + 3600000), /空闲/)
  assert.equal(rotationReason({ ...last, count: 100 }, { ...defaults, idleMinutes: 0, maxMessages: 0, dailyResetHour: -1 }, four + 86400000), '')
  assert.match(rotationReason(last, { ...defaults, idleMinutes: 0, dailyResetHour: 0 }, four + 86400000), /每日/)
  assert.equal(parseSessionCommand('/newsletter'), null)
  assert.deepEqual(parseSessionCommand('/NEW 问题\n第二行'), { name: 'new', body: '问题\n第二行' })
})

test('existing routing choices survive upgrade and new installs still use unified mode', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-upgrade-'))
  try {
    const store = new StateStore(dir)
    assert.equal(store.getConfig().routingMode, 'unified')
    store.writeJsonSecure('config.json', { routingMode: 'direct', defaultBot: 'B' })
    const config = store.saveConfig({ sessionPolicy: { idleMinutes: 0 } })
    assert.equal(config.routingMode, 'direct')
    assert.equal(config.defaultBot, 'B')
    assert.deepEqual(config.sessionPolicy, { ...defaults, idleMinutes: 0 })
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('queued /continue does not swap history before delivery and can be superseded by /new', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-queue-'))
  try {
    const now = Date.now()
    const chats = ['A', 'B', 'C'].map(id => ({ id, title: id, closed: false }))
    const store = new StateStore(dir)
    const previous = { ...chats[0], lastSent: now, count: 2 }
    const current = { ...chats[1], lastSent: now, count: 1 }
    store.writeJsonSecure('sessions.json', { bot: { previous, current } })
    const plan = (command?: 'new' | 'continue' | 'status', hasContent = true, allowManualReset = true) =>
      planSession({
        store, key: 'bot', bot: 'Bot', now, command, hasContent, chats,
        policy: { ...defaults, allowManualReset }
      })
    const queued = plan('continue', false)
    if (!('reply' in queued)) throw new Error('Expected local confirmation')
    assert.match(queued.reply, /「A」/)
    const failed = plan()
    if ('reply' in failed) throw new Error(failed.reply)
    assert.equal(failed.chatArg, 'A')
    // No acknowledgement: B must still be current, even if manual controls are disabled.
    const status = plan('status')
    if (!('reply' in status)) throw new Error('Expected local status')
    assert.match(status.reply, /B · 已发送 1 条/)
    const disabled = plan(undefined, true, false)
    if ('reply' in disabled) throw new Error(disabled.reply)
    assert.equal(disabled.chatArg, 'B')
    assert.ok('reply' in plan('new', false))
    const fresh = plan()
    if ('reply' in fresh) throw new Error(fresh.reply)
    assert.equal(fresh.chatArg, 'new')
    chats[2].title = fresh.subject!
    fresh.accepted()
    const resume = plan('continue')
    if ('reply' in resume) throw new Error(resume.reply)
    assert.equal(resume.chatArg, 'B')
    assert.ok('reply' in plan('continue', false))
    chats[1].closed = true
    assert.ok('reply' in plan())
    const next = plan()
    if ('reply' in next) throw new Error(next.reply)
    assert.equal(next.chatArg, 'C')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('history survives restart, pending commands survive failed sends and missing/closed chats never get mail', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-history-'))
  try {
    const store = new StateStore(dir)
    const chats: ChatRow[] = []
    let now = Date.now()
    const plan = (command?: 'new' | 'continue' | 'status', hasContent = true, key = 'a', allowManualReset = true) =>
      planSession({ store: new StateStore(dir), bot: 'Test', key, policy: { ...defaults, allowManualReset },
        command, hasContent, now, chats })
    const send = (expected: string, command?: 'new' | 'continue', accept = true) => {
      const p = plan(command)
      if ('reply' in p) throw new Error(p.reply)
      assert.equal(p.chatArg, expected)
      if (!accept) return
      if (p.subject) chats.push({ title: p.subject, id: `chat${chats.length}` })
      p.accepted()
    }
    assert.ok('reply' in plan('continue', false))
    send('new')
    send('chat0')
    now += 3600000
    send('chat0', 'continue')
    send('chat0')
    now += 3600000
    send('new')
    send('chat1')
    assert.ok('reply' in plan('new', false))
    assert.ok('reply' in plan('continue', false))
    send('chat1')
    assert.ok('reply' in plan('new', false))
    send('new', undefined, false)
    send('new')
    assert.ok('reply' in plan('continue', false))
    send('chat1')
    assert.ok('reply' in plan('new', true, 'a', false))
    send('chat1')
    assert.ok('reply' in plan('continue', true, 'other-owner'))
    chats[2].closed = true
    assert.ok('reply' in plan('continue'))
    chats[2].closed = false
    chats[1].closed = true
    chats[2].home = true
    assert.ok('reply' in plan('continue'))
    send('new')
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(store.filePath('sessions.json')).mode & 0o777, 0o600)
    }
    store.clearAccount()
    assert.ok(!fs.existsSync(store.filePath('sessions.json')))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('WeChat → bridge → Orca: no model calls for commands, cap, switching, other bot and pending replies', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-flow-'))
  const chats: ChatRow[] = []
  const sent: string[] = []
  const replies: string[] = []
  const prompts: string[] = []
  let batch = 0
  let oldAnswerReady = false
  const messages = [
    '/status', '/continue', '第一条', '第二条', '第三条', '/continue 回到第一组', '/new',
    '/status', '新的问题', '@B /new 独立问题', '/new 另一个问题', '/continue', '追问', '/status'
  ]
  const bridge = new WeixinBridgeService({
    stateDir: root,
    runOrca(args) {
      const cmd = args.slice(0, 2).join(' ')
      const arg = (name: string) => args[args.indexOf(name) + 1]
      if (cmd === 'bot list') return JSON.stringify({ bots: ['A', 'B'].map(name => ({ name, id: name })) })
      if (cmd === 'bot chats') return JSON.stringify({ result: { chats } })
      if (cmd === 'terminal list') return JSON.stringify({ terminals: [{ handle: 'term_bridge', title: 'WeChat Bridge', connected: true }] })
      if (cmd === 'orchestration inbox') {
        return JSON.stringify({ messages: oldAnswerReady
          ? [{ id: 'answer', payload: { requestId: 'msg_1', botAnswer: { from: 'A' } }, body: '旧会话的结果' }]
          : [] })
      }
      if (cmd !== 'orchestration send') throw new Error(cmd)
      const chat = arg('--chat')
      sent.push(`${arg('--to')}/${chat}`)
      prompts.push(fs.readFileSync(arg('--body-file'), 'utf8'))
      if (chat === 'new') chats.push({ id: `c${chats.length}`, title: arg('--subject') })
      return JSON.stringify({ result: { messageId: `msg_${sent.length}` } })
    },
    async fetchFn(url, init) {
      if (String(url).endsWith('/getupdates') && batch < 2) {
        const unified = batch++ === 0
        if (!unified) bridge.store.saveConfig({ routingMode: 'direct' })
        return Response.json({
          get_updates_buf: unified ? 'unified' : 'done',
          msgs: (unified ? ['/new 不应进入主会话'] : messages).map((text, i) => ({
            message_id: `${batch}-${i}`, message_type: 1, from_user_id: 'owner', context_token: 'ctx',
            item_list: [{ type: 1, text_item: { text } }]
          }))
        })
      }
      if (String(url).endsWith('/sendmessage')) {
        replies.push(JSON.parse(String(init?.body)).msg.item_list[0].text_item.text)
      }
      return Response.json({ ret: 0, msgs: [] })
    }
  })
  try {
    bridge.store.saveAccount({
      accountId: 'acc', botToken: 'test', ownerUserId: 'owner', savedAt: '',
      baseUrl: 'https://example.invalid', cdnBaseUrl: ''
    })
    bridge.store.saveConfig({ routingMode: 'unified', defaultBot: 'A', sessionPolicy: { maxMessages: 2, dailyResetHour: -1 } })
    await bridge.start()
    const deadline = Date.now() + 3000
    while (bridge.store.getSyncBuf() !== 'done' && Date.now() < deadline) await new Promise(r => setTimeout(r, 10))
    assert.equal(bridge.store.getSyncBuf(), 'done')
    assert.deepEqual(sent, ['bot:A/new', 'bot:A/c0', 'bot:A/new', 'bot:A/c0', 'bot:A/new', 'bot:B/new', 'bot:A/new', 'bot:A/c2'])
    assert.equal(bridge.getPendingRequests().length, sent.length)
    assert.equal(replies.length, 7)
    assert.match(replies.shift()!, /统一入口模式/)
    assert.match(replies[1], /没有可续接/)
    assert.match(replies[3], /手动换新/)
    assert.match(replies[5], /已发送 1 条/)
    assert.match(prompts[3], /回到第一组/)
    assert.match(prompts[5], /独立问题/)
    assert.ok(!prompts.some(p => /\/(continue|new|status)\b/.test(p)))
    oldAnswerReady = true
    await bridge.stop()
    assert.equal(replies.at(-1), '旧会话的结果')
    assert.equal(bridge.getPendingRequests().length, sent.length - 1)
  } finally {
    await bridge.dispose()
    fs.rmSync(root, { recursive: true, force: true })
  }
})
