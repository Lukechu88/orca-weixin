import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { WeixinBridgeService } from './bridge'

for (const routingMode of ['unified', 'direct'] as const) {
  test(`background ${routingMode} routing forwards only the original sender's marked reply`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-bridge-'))
    const bot = routingMode === 'direct' ? 'Assistant' : 'Entry'
    const session = routingMode === 'direct' ? 'subchat' : 'home'
    const cases = ['bare', 'wrapped', 'duplicate', 'truncated', 'outside', 'shared', 'wrong-session', 'ambiguous']
    const commands: string[][] = []
    const outputs: string[][] = []
    let index = -1
    let prompt = ''
    let polls = 0
    const inbound = (id: string, sender = 'owner') => ({
      message_id: id, from_user_id: sender, message_type: 1, context_token: `context-${id}`,
      item_list: [{ type: 1, text_item: { text: `@Assistant question ${id}` } }]
    })
    const bridge = new WeixinBridgeService({
      stateDir: root,
      runOrca(args) {
        const [group, action] = args
        if (group === 'bot' && action === 'list') {
          return JSON.stringify({ result: { bots: ['Entry', 'Assistant'].map(name => ({ id: name, name })) } })
        }
        commands.push(args)
        let result
        if (group === 'bot' && action === 'chats') {
          index++
          const chats = [
            { id: 'home', home: true, closed: false, title: 'Home' },
            { id: 'subchat', home: false, closed: false, title: '微信 ClawBot' }
          ]
          if (cases[index] === 'ambiguous') chats.push(...chats)
          result = { chats }
        } else if (action === 'send') {
          prompt = args[3]
          result = { status: 'accepted', receipt: { requestId: `request-${index}`, orcaSessionId: session } }
        } else if (action === 'wait') {
          result = {
            requestId: args[2], orcaSessionId: session, status: 'done', outcome: 'success',
            turn: cases[index] === 'shared' ? 'shared' : 'own'
          }
        } else if (action === 'read') {
          const marker = prompt.split('\n').pop()
          const header = cases[index] === 'wrapped' ? `[微信回信 ${marker}]` : marker
          const user = { kind: 'message', role: 'user', text: prompt }
          const reply = { kind: 'message', role: 'assistant', text: `${header}\nanswer-${index}` }
          const next = { ...user, text: 'next user message' }
          const entries = [reply, user]
          if (cases[index] === 'outside') entries.push(next)
          const candidate = { ...reply, shortened: cases[index] === 'truncated' }
          entries.push(candidate)
          if (cases[index] === 'duplicate') entries.push(reply)
          entries.push(next, { ...reply, text: 'unrelated final answer' })
          result = { orcaSessionId: cases[index] === 'wrong-session' ? 'other' : session, entries }
        } else throw new Error('unexpected command')
        return JSON.stringify({ result })
      },
      async fetchFn(url, init) {
        if (String(url).endsWith('/getupdates')) {
          return Response.json({ msgs: polls++ === 0 ? [
            inbound('foreign', 'stranger'), ...cases.map(id => inbound(id)), inbound('bare')
          ] : [] })
        }
        if (String(url).endsWith('/sendmessage')) {
          const { msg } = JSON.parse(String(init?.body))
          outputs.push([msg.to_user_id, msg.context_token, msg.item_list[0].text_item.text])
        }
        return Response.json({ ret: 0 })
      }
    })
    try {
      bridge.store.saveAccount({
        accountId: 'fixture', botToken: 'fixture', ownerUserId: 'owner',
        baseUrl: 'https://example.invalid', cdnBaseUrl: '', savedAt: ''
      })
      bridge.store.saveConfig({ routingMode, entryBot: 'Entry', defaultBot: 'Entry' })
      await bridge.start()
      const deadline = Date.now() + 2500
      while (polls < 2 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
      assert.equal(index, cases.length - 1)
      const sends = commands.filter(args => args[1] === 'send')
      assert.equal(sends.length, cases.length - 1)
      assert.ok(sends.every(args => args[0] === 'agent' && args[2] === `orca_session_id:${session}`))
      assert.ok(commands.filter(args => args[1] === 'chats').every(args => args[3] === bot))
      assert.ok(commands.every(args => !args.includes('--from')))
      assert.deepEqual(outputs, [
        ['owner', 'context-bare', '【Assistant】\nanswer-0'],
        ['owner', 'context-wrapped', '【Assistant】\nanswer-1']
      ])
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
}
