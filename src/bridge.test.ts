import crypto from 'node:crypto'
import { execFile, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import {
  WeixinBridgeService,
  buildOrcaEnv,
  describeOrcaFailure,
  resolveBridgeTerminalCommand,
  resolveOrcaBin
} from './bridge'
import { splitLongText } from './ilink'
import { formatAgentsListReply } from './routing'
import { StateStore, quoteCacheBindingId, type QuoteCache } from './state'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

function withUnsetTerminalHandle<T>(fn: () => Promise<T> | T): Promise<T> | T {
  const prev = process.env.ORCA_TERMINAL_HANDLE
  delete process.env.ORCA_TERMINAL_HANDLE
  const restore = () => {
    if (prev !== undefined) process.env.ORCA_TERMINAL_HANDLE = prev
    else delete process.env.ORCA_TERMINAL_HANDLE
  }
  try {
    const result = fn()
    if (result && typeof (result as Promise<T>).finally === 'function') {
      return (result as Promise<T>).finally(restore)
    }
    restore()
    return result
  } catch (err) {
    restore()
    throw err
  }
}

test('describeOrcaFailure translates known Orca CLI failures into actionable Chinese messages', () => {
  assert.match(describeOrcaFailure(new Error('no_active_sender_terminal')), /no_active_sender_terminal/)
  assert.match(
    describeOrcaFailure(new Error('terminal_not_found: no live pane'), { bot: 'WeChat-Bot' }),
    /WeChat-Bot.*Home Chat/
  )
  assert.match(describeOrcaFailure(new Error('No bot named Codex'), { bot: 'Codex' }), /没有名为 “Codex”/)
  assert.match(describeOrcaFailure(new Error('spawn orca ENOENT')), /找不到 orca/)
  assert.match(
    describeOrcaFailure(new Error('Cannot start the screen reader because it cannot connect to the Desktop.')),
    /GNOME Orca/
  )
  assert.match(describeOrcaFailure(new Error('connect ECONNREFUSED')), /连不上 Orca 主进程/)
  assert.equal(describeOrcaFailure(new Error('Error: Command failed: orca\nsomething broke')), 'something broke')
})

test('resolveOrcaBin, buildOrcaEnv, and resolveBridgeTerminalCommand handle Windows and POSIX correctly', () => {
  const winRootCli = 'C:\\Users\\Jacky\\AppData\\Local\\Programs\\orca\\resources\\bin\\orca.exe'
  const winCustomCli = 'D:\\CustomOrca\\bin\\orca.exe'
  const winPortableCli = 'E:\\Portable\\Orca\\resources\\bin\\orca.exe'
  const winProgFilesCli = 'C:\\Program Files\\Orca\\resources\\bin\\orca.exe'

  // Windows: resolves sibling resources\bin\orca.exe from process.execPath even when ORCA_CLI_COMMAND is bare "orca"
  assert.equal(
    resolveOrcaBin({
      platform: 'win32',
      execPath: 'C:\\Users\\Jacky\\AppData\\Local\\Programs\\orca\\Orca.exe',
      env: { ORCA_CLI_COMMAND: 'orca' },
      existsSync: (p) => p === winRootCli
    }),
    winRootCli
  )

  // Windows: explicit existing absolute ORCA_CLI_COMMAND takes precedence
  assert.equal(
    resolveOrcaBin({
      platform: 'win32',
      execPath: 'C:\\Users\\Jacky\\AppData\\Local\\Programs\\orca\\Orca.exe',
      env: { ORCA_CLI_COMMAND: winCustomCli },
      existsSync: (p) => p === winCustomCli || p === winRootCli
    }),
    winCustomCli
  )

  // Windows: ORCA_APP_EXECUTABLE resolves portable install when running under standalone node.exe
  assert.equal(
    resolveOrcaBin({
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      env: { ORCA_APP_EXECUTABLE: 'E:\\Portable\\Orca\\Orca.exe' },
      existsSync: (p) => p === winPortableCli
    }),
    winPortableCli
  )

  // Windows: falls back to %LOCALAPPDATA% and %ProgramFiles% when execPath is standalone node.exe
  assert.equal(
    resolveOrcaBin({
      platform: 'win32',
      execPath: 'C:\\Program Files\\nodejs\\node.exe',
      env: { LOCALAPPDATA: 'C:\\Users\\Jacky\\AppData\\Local', ProgramFiles: 'C:\\Program Files' },
      existsSync: (p) => p === winProgFilesCli
    }),
    winProgFilesCli
  )

  // POSIX: resolves macOS bundle CLI and ignores empty HOME (never checks relative .local/bin/orca)
  const checkedPosix: string[] = []
  assert.equal(
    resolveOrcaBin({
      platform: 'darwin',
      execPath: '/Applications/Orca.app/Contents/MacOS/Orca',
      env: { HOME: '' },
      existsSync: (p) => {
        checkedPosix.push(p)
        return p === '/opt/homebrew/bin/orca'
      }
    }),
    '/opt/homebrew/bin/orca'
  )
  assert.ok(checkedPosix.every((p) => p.startsWith('/')), 'POSIX candidates must all be absolute')

  // Windows PATH env: preserves existing mixed-case Path key (no duplicate PATH), uses ';', no POSIX entries
  const winEnv = buildOrcaEnv({
    platform: 'win32',
    env: { Path: 'C:\\Windows\\System32;C:\\Windows' },
    orcaBin: winRootCli
  })
  assert.equal(Object.keys(winEnv).filter((k) => k.toLowerCase() === 'path').length, 1)
  assert.equal(
    winEnv.Path,
    'C:\\Users\\Jacky\\AppData\\Local\\Programs\\orca\\resources\\bin;C:\\Windows\\System32;C:\\Windows'
  )
  assert.equal(winEnv.PATH, undefined)

  // POSIX PATH env: uses ':', deduplicates entries, and keeps /usr/bin after user PATH
  const posixEnv = buildOrcaEnv({
    platform: 'darwin',
    env: { HOME: '/Users/luke', PATH: '/custom/bin:/usr/bin:/bin' },
    orcaBin: '/Applications/Orca.app/Contents/Resources/bin/orca'
  })
  assert.equal(
    posixEnv.PATH,
    '/Applications/Orca.app/Contents/Resources/bin:/Users/luke/.local/bin:/opt/homebrew/bin:/usr/local/bin:/custom/bin:/usr/bin:/bin'
  )

  // Linux: resolves $XDG_CONFIG_HOME/orca/linux-orca-cli-shim/orca even when GNOME /usr/bin/orca exists
  const xdgShim = '/home/alice/xdg-cfg/orca/linux-orca-cli-shim/orca'
  const homeShim = '/home/alice/.config/orca/linux-orca-cli-shim/orca'
  assert.equal(
    resolveOrcaBin({
      platform: 'linux',
      execPath: '/usr/bin/node',
      env: {
        HOME: '/home/alice',
        XDG_CONFIG_HOME: '/home/alice/xdg-cfg',
        ORCA_CLI_COMMAND: 'orca',
        PATH: '/usr/bin:/bin'
      },
      existsSync: (p) => p === xdgShim || p === '/usr/bin/orca'
    }),
    xdgShim
  )

  // Linux: resolves default ~/.config/orca/linux-orca-cli-shim/orca when XDG_CONFIG_HOME is unset
  assert.equal(
    resolveOrcaBin({
      platform: 'linux',
      execPath: '/usr/bin/node',
      env: { HOME: '/home/alice', PATH: '/usr/bin:/bin' },
      existsSync: (p) => p === homeShim || p === '/usr/bin/orca'
    }),
    homeShim
  )

  // Linux: explicit existing absolute ORCA_CLI_COMMAND takes precedence over shim
  assert.equal(
    resolveOrcaBin({
      platform: 'linux',
      execPath: '/usr/bin/node',
      env: { HOME: '/home/alice', ORCA_CLI_COMMAND: '/opt/custom/orca' },
      existsSync: (p) => p === '/opt/custom/orca' || p === homeShim
    }),
    '/opt/custom/orca'
  )

  // Linux: resolves packaged resources/bin/orca sibling or custom non-system PATH entry
  assert.equal(
    resolveOrcaBin({
      platform: 'linux',
      execPath: '/opt/Orca/orca',
      env: { HOME: '/home/alice', PATH: '/usr/bin:/bin' },
      existsSync: (p) => p === '/opt/Orca/resources/bin/orca' || p === '/usr/bin/orca'
    }),
    '/opt/Orca/resources/bin/orca'
  )
  assert.equal(
    resolveOrcaBin({
      platform: 'linux',
      execPath: '/usr/bin/node',
      env: { HOME: '/home/alice', PATH: '/usr/bin:/opt/my-orca/bin:/bin' },
      existsSync: (p) => p === '/opt/my-orca/bin/orca' || p === '/usr/bin/orca'
    }),
    '/opt/my-orca/bin/orca'
  )

  // Linux: when no real Orca CLI exists (only GNOME /usr/bin/orca), NEVER fall back to bare 'orca' or /usr/bin/orca
  const missingLinuxBin = resolveOrcaBin({
    platform: 'linux',
    execPath: '/usr/bin/node',
    env: { HOME: '/home/alice', PATH: '/usr/bin:/bin' },
    existsSync: (p) => p === '/usr/bin/orca' || p === '/bin/orca'
  })
  assert.equal(missingLinuxBin, homeShim)
  assert.notEqual(missingLinuxBin, 'orca')
  assert.notEqual(missingLinuxBin, '/usr/bin/orca')

  // Linux PATH env: puts shim dir before user PATH and never prepends /usr/bin ahead of user PATH
  const linuxEnv = buildOrcaEnv({
    platform: 'linux',
    env: { HOME: '/home/alice', PATH: '/home/alice/bin:/usr/bin' },
    orcaBin: homeShim
  })
  const linuxPathEntries = (linuxEnv.PATH || '').split(':')
  assert.equal(linuxPathEntries[0], '/home/alice/.config/orca/linux-orca-cli-shim')
  assert.ok(
    linuxPathEntries.indexOf('/home/alice/bin') < linuxPathEntries.indexOf('/usr/bin'),
    '/usr/bin must not be prepended ahead of user PATH on Linux'
  )

  // Bridge terminal keepalive command per platform
  assert.equal(resolveBridgeTerminalCommand('win32'), 'while ($true) { Start-Sleep -Seconds 3600 }')
  assert.equal(resolveBridgeTerminalCommand('darwin'), 'while :; do sleep 3600; done')
  assert.equal(resolveBridgeTerminalCommand('linux'), 'while :; do sleep 3600; done')
})

test('resolveSenderHandle enforces env -> live connected config -> bridge title -> none (including empty terminal list)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-sender-'))
  let mode: 'mixed' | 'empty' | 'error' = 'mixed'

  const bridge = new WeixinBridgeService({
    stateDir: root,
    runOrca(args) {
      if (args[0] === 'terminal' && args[1] === 'list') {
        if (mode === 'error') throw new Error('connect ECONNREFUSED')
        if (mode === 'empty') return JSON.stringify({ result: { terminals: [] } })
        return JSON.stringify({
          result: {
            terminals: [
              { handle: 'term_disconnected', title: 'Old Bridge', connected: false, orphaned: false },
              { handle: 'term_orphaned', title: 'Orphaned Bridge', connected: true, orphaned: true },
              { handle: 'term_live_other', title: 'Shell', connected: true, orphaned: false },
              { handle: 'term_live_bridge', title: 'WeChat Bridge', connected: true, orphaned: false }
            ]
          }
        })
      }
      throw new Error(`Unexpected orca call: ${args.join(' ')}`)
    }
  })

  try {
    // 1. Env var wins immediately without querying terminals
    const prevEnv = process.env.ORCA_TERMINAL_HANDLE
    process.env.ORCA_TERMINAL_HANDLE = 'term_from_env'
    try {
      const envRes = bridge.resolveSenderHandle(true)
      assert.equal(envRes.handle, 'term_from_env')
      assert.equal(envRes.source, 'env')
    } finally {
      if (prevEnv !== undefined) process.env.ORCA_TERMINAL_HANDLE = prevEnv
      else delete process.env.ORCA_TERMINAL_HANDLE
    }

    withUnsetTerminalHandle(() => {
      // 2. Configured handle is accepted when live & connected
      bridge.store.saveConfig({ terminalHandle: 'term_live_other' })
      const liveCfg = bridge.resolveSenderHandle(true)
      assert.equal(liveCfg.handle, 'term_live_other')
      assert.equal(liveCfg.source, 'config')

      // 3. Disconnected configured handle is rejected and falls back to live bridge-titled terminal
      bridge.store.saveConfig({ terminalHandle: 'term_disconnected' })
      const disconnectedRes = bridge.resolveSenderHandle(true)
      assert.equal(disconnectedRes.handle, 'term_live_bridge')
      assert.equal(disconnectedRes.source, 'auto')

      // 4. Orphaned configured handle is also rejected
      bridge.store.saveConfig({ terminalHandle: 'term_orphaned' })
      const orphanedRes = bridge.resolveSenderHandle(true)
      assert.equal(orphanedRes.handle, 'term_live_bridge')
      assert.equal(orphanedRes.source, 'auto')

      // 5. When terminal list succeeds with 0 terminals (e.g. after Orca restart),
      //    stale configured handle must NOT be trusted so auto-create can run.
      mode = 'empty'
      bridge.store.saveConfig({ terminalHandle: 'term_stale_before_restart' })
      const emptyRes = bridge.resolveSenderHandle(true)
      assert.equal(emptyRes.handle, null)
      assert.equal(emptyRes.source, 'none')

      // 6. When terminal list itself fails transiently, best-effort fallback to configured handle
      mode = 'error'
      const errRes = bridge.resolveSenderHandle(true)
      assert.equal(errRes.handle, 'term_stale_before_restart')
      assert.equal(errRes.source, 'config')
    })
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('unified mode auto-creates sender terminal, filters Orca 1.4.300 fallback notices, and forwards only matching replies', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-unified-'))
    const calls: string[][] = []
    const sentPrompts: string[] = []
    const sentWeixin: Array<{ to: string; text: string; contextToken?: string }> = []
    let polls = 0
    let createCount = 0
    let inboxPolls = 0

    const bridge = new WeixinBridgeService({
      stateDir: root,
      runOrca(args) {
        calls.push(args)
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({
            result: {
              bots: [
                { id: 'b1', name: 'Entry', agent: 'antigravity' },
                { id: 'b2', name: 'Codex', agent: 'codex' }
              ]
            }
          })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          // Simulate Orca restart: 0 live terminals despite stale handle in config
          return JSON.stringify({ result: { terminals: [] } })
        }
        if (args[0] === 'terminal' && args[1] === 'create') {
          createCount++
          return JSON.stringify({ result: { terminal: { handle: 'term_auto_bridge_1' } } })
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          const bodyIdx = args.indexOf('--body-file')
          if (bodyIdx !== -1 && args[bodyIdx + 1]) {
            sentPrompts.push(fs.readFileSync(args[bodyIdx + 1], 'utf-8'))
          }
          return JSON.stringify({ result: { messageId: 'msg_req_unified_1' } })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          inboxPolls++
          const messages: Record<string, unknown>[] = [
            // Original question itself (must be ignored)
            {
              id: 'msg_req_unified_1',
              type: 'question',
              thread_id: null,
              from_handle: 'term_auto_bridge_1',
              body: 'question body',
              payload: JSON.stringify({ botRequest: { from: 'agent' } })
            },
            // Another agent's unrelated answer (must be ignored)
            {
              id: 'msg_unrelated',
              type: 'status',
              thread_id: 'msg_other_agent_req',
              from_handle: 'bot:Codex',
              body: 'unrelated answer',
              payload: JSON.stringify({ requestId: 'msg_other_agent_req', botAnswer: { from: 'Codex' } })
            },
            // Old Orca fallback notice (must be filtered)
            {
              id: 'msg_old_fallback',
              type: 'status',
              thread_id: 'msg_req_unified_1',
              from_handle: 'orca_session_id:s1',
              body: 'Entry ended its turn without a reply.',
              payload: null
            },
            // Orca 1.4.300 fallback notice (must be filtered and NOT mark request delivered)
            {
              id: 'msg_new_fallback',
              type: 'status',
              thread_id: 'msg_req_unified_1',
              from_handle: 'orca_session_id:s1',
              body: "Entry ended its turn without answering your question, so do it yourself or tell your owner that Entry couldn't take it.",
              payload: null
            }
          ]
          // Real botAnswer arrives alongside the fallback notices
          if (inboxPolls >= 2) {
            messages.push({
              id: 'msg_real_answer',
              type: 'status',
              thread_id: 'msg_req_unified_1',
              from_handle: 'orca_session_id:s1',
              body: '你好，已通过 orchestration reply 回复！',
              payload: JSON.stringify({
                requestId: 'msg_req_unified_1',
                botAnswer: { from: 'Entry', answers: 'your question' }
              })
            })
          }
          // Follow-up reply to the same request on a later poll (must also be relayed once)
          if (inboxPolls >= 3) {
            messages.push({
              id: 'msg_followup_answer',
              type: 'status',
              thread_id: 'msg_req_unified_1',
              from_handle: 'orca_session_id:s1',
              body: '这是第二条跟进回复。',
              payload: JSON.stringify({
                requestId: 'msg_req_unified_1',
                botAnswer: { from: 'Entry', answers: 'your question' }
              })
            })
          }
          return JSON.stringify({ result: { messages } })
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      },
      async fetchFn(url, init) {
        if (String(url).endsWith('/getupdates')) {
          return Response.json({
            msgs:
              polls++ === 0
                ? [
                    {
                      message_id: 'wx-1',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-1',
                      item_list: [{ type: 1, text_item: { text: '测试一下' } }]
                    }
                  ]
                : []
          })
        }
        if (String(url).endsWith('/sendmessage')) {
          const { msg } = JSON.parse(String(init?.body))
          sentWeixin.push({
            to: msg.to_user_id,
            contextToken: msg.context_token,
            text: msg.item_list[0].text_item.text
          })
          return new Response(`{"ret":0,"message_id":75411940000000000${sentWeixin.length}}`, {
            status: 200
          })
        }
        return Response.json({ ret: 0 })
      }
    })

    try {
      bridge.store.saveAccount({
        accountId: 'acc-1',
        botToken: 'tok-1',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge.store.saveConfig({
        routingMode: 'unified',
        entryBot: 'Entry',
        defaultBot: 'Entry',
        terminalHandle: 'term_stale_from_old_session'
      })

      await bridge.start()
      const deadline = Date.now() + 6000
      while (sentWeixin.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50))
      }

      assert.equal(createCount, 1, 'should auto-create WeChat Bridge terminal when stale handle is gone')
      assert.equal(bridge.store.getConfig().terminalHandle, 'term_auto_bridge_1')

      const sendCall = calls.find((c) => c[0] === 'orchestration' && c[1] === 'send')
      assert.ok(sendCall, 'should invoke orchestration send')
      assert.equal(sendCall[sendCall.indexOf('--from') + 1], 'term_auto_bridge_1')
      assert.equal(sendCall[sendCall.indexOf('--to') + 1], 'bot:Entry')

      assert.equal(sentPrompts.length, 1)
      assert.match(sentPrompts[0], /orca orchestration reply --id/, 'prompt should instruct bot to use orchestration reply')

      assert.deepEqual(sentWeixin, [
        {
          to: 'owner',
          contextToken: 'ctx-1',
          text: '你好，已通过 orchestration reply 回复！'
        },
        {
          to: 'owner',
          contextToken: 'ctx-1',
          text: '这是第二条跟进回复。'
        }
      ])
      assert.ok(bridge.store.getDeliveredReqs()['msg_req_unified_1'], 'request should be marked delivered')
      assert.ok(bridge.store.getDeliveredReplies()['msg_real_answer'], 'first reply should be marked delivered')
      assert.ok(bridge.store.getDeliveredReplies()['msg_followup_answer'], 'second reply should be marked delivered')
      assert.ok(bridge.store.getRelayReqs()['msg_req_unified_1'], 'request metadata should be preserved for later replies')
      assert.equal(
        bridge.store.getQuoteCacheEntry('754119400000000001')?.text,
        '你好，已通过 orchestration reply 回复！'
      )
      assert.equal(bridge.store.getQuoteCacheEntry('754119400000000002')?.text, '这是第二条跟进回复。')
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('direct mode resolves existing subchat ID, creates new subchat titled 微信 ClawBot when absent, and falls back on older CLI', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-direct-'))
    const sendCalls: string[][] = []
    let polls = 0

    const bridge = new WeixinBridgeService({
      stateDir: root,
      runOrca(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({
            result: {
              bots: [
                { id: 'b1', name: 'BotHasSubchat', agent: 'antigravity' },
                { id: 'b2', name: 'BotNoSubchat', agent: 'codex' },
                { id: 'b3', name: 'BotLegacyCli', agent: 'grok' }
              ]
            }
          })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return JSON.stringify({
            result: { terminals: [{ handle: 'term_bridge', title: 'WeChat Bridge', connected: true }] }
          })
        }
        if (args[0] === 'bot' && args[1] === 'chats') {
          const botName = args[args.indexOf('--bot') + 1]
          if (botName === 'BotHasSubchat') {
            return JSON.stringify({
              result: {
                chats: [
                  { id: 'home-1', title: 'Home', home: true, closed: false, lastActivityAt: 300 },
                  { id: 'closed-sub', title: '微信 ClawBot', home: false, closed: true, lastActivityAt: 500 },
                  { id: 'older-sub', title: '微信 ClawBot', home: false, closed: false, lastActivityAt: 100 },
                  { id: 'active-sub', title: '微信 ClawBot', home: false, closed: false, lastActivityAt: 200 }
                ]
              }
            })
          }
          if (botName === 'BotNoSubchat') {
            return JSON.stringify({
              result: {
                chats: [{ id: 'home-2', title: 'Home', home: true, closed: false, lastActivityAt: 100 }]
              }
            })
          }
          throw new Error('Unknown command: bot chats')
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          sendCalls.push(args)
          return JSON.stringify({ result: { messageId: `msg_direct_${sendCalls.length}` } })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return JSON.stringify({ result: { messages: [] } })
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      },
      async fetchFn(url) {
        if (String(url).endsWith('/getupdates')) {
          return Response.json({
            msgs:
              polls++ === 0
                ? [
                    {
                      message_id: 'd1',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-d1',
                      item_list: [{ type: 1, text_item: { text: '@BotHasSubchat 你好' } }]
                    },
                    {
                      message_id: 'd2',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-d2',
                      item_list: [{ type: 1, text_item: { text: '@BotNoSubchat 首次提问' } }]
                    },
                    {
                      message_id: 'd3',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-d3',
                      item_list: [{ type: 1, text_item: { text: '@BotLegacyCli 兼容测试' } }]
                    }
                  ]
                : []
          })
        }
        return Response.json({ ret: 0 })
      }
    })

    try {
      bridge.store.saveAccount({
        accountId: 'acc-2',
        botToken: 'tok-2',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge.store.saveConfig({ routingMode: 'direct', defaultBot: 'BotHasSubchat' })

      await bridge.start()
      const deadline = Date.now() + 2500
      while (sendCalls.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }

      assert.equal(sendCalls.length, 3)

      // 1. Existing open subchat -> uses most recent open chat ID, preserves user subject
      assert.equal(sendCalls[0][sendCalls[0].indexOf('--to') + 1], 'bot:BotHasSubchat')
      assert.equal(sendCalls[0][sendCalls[0].indexOf('--chat') + 1], 'active-sub')
      assert.match(sendCalls[0][sendCalls[0].indexOf('--subject') + 1], /你好/)

      // 2. Absent subchat -> uses --chat new with --subject "微信 ClawBot"
      assert.equal(sendCalls[1][sendCalls[1].indexOf('--to') + 1], 'bot:BotNoSubchat')
      assert.equal(sendCalls[1][sendCalls[1].indexOf('--chat') + 1], 'new')
      assert.equal(sendCalls[1][sendCalls[1].indexOf('--subject') + 1], '微信 ClawBot')

      // 3. Legacy CLI without `bot chats` -> falls back to literal title
      assert.equal(sendCalls[2][sendCalls[2].indexOf('--to') + 1], 'bot:BotLegacyCli')
      assert.equal(sendCalls[2][sendCalls[2].indexOf('--chat') + 1], '微信 ClawBot')
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('dispatch failure writes errors.log, notifies WeChat with readable reason, and rate-limits terminal creation', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-errlog-'))
    const sentTexts: string[] = []
    let polls = 0
    let createAttempts = 0

    const bridge = new WeixinBridgeService({
      stateDir: root,
      runOrca(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({ result: { bots: [{ id: 'b1', name: 'Entry' }] } })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return JSON.stringify({ result: { terminals: [] } })
        }
        if (args[0] === 'terminal' && args[1] === 'create') {
          createAttempts++
          throw new Error('ECONNREFUSED: failed to reach Orca')
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return JSON.stringify({ result: { messages: [] } })
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      },
      async fetchFn(url, init) {
        if (String(url).endsWith('/getupdates')) {
          return Response.json({
            msgs:
              polls++ === 0
                ? [
                    {
                      message_id: 'e1',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-e1',
                      item_list: [{ type: 1, text_item: { text: 'first' } }]
                    },
                    {
                      message_id: 'e2',
                      from_user_id: 'owner',
                      message_type: 1,
                      context_token: 'ctx-e2',
                      item_list: [{ type: 1, text_item: { text: 'second' } }]
                    }
                  ]
                : []
          })
        }
        if (String(url).endsWith('/sendmessage')) {
          const { msg } = JSON.parse(String(init?.body))
          sentTexts.push(msg.item_list[0].text_item.text)
        }
        return Response.json({ ret: 0 })
      }
    })

    try {
      bridge.store.saveAccount({
        accountId: 'acc-3',
        botToken: 'tok-3',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge.store.saveConfig({ routingMode: 'unified', entryBot: 'Entry', defaultBot: 'Entry' })

      await bridge.start()
      const deadline = Date.now() + 2500
      while (sentTexts.length < 2 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }

      assert.equal(createAttempts, 1, 'terminal creation should be rate-limited across rapid failures')
      assert.equal(sentTexts.length, 2)
      assert.match(sentTexts[0], /投递到 Orca \(Entry\) 失败/)
      assert.match(sentTexts[0], /no_active_sender_terminal/)
      assert.match(sentTexts[0], /errors\.log/)

      const logFile = path.join(root, 'errors.log')
      assert.ok(fs.existsSync(logFile), 'errors.log should be written')
      const logContent = fs.readFileSync(logFile, 'utf-8')
      assert.match(logContent, /\[createSenderTerminal\]/)
      assert.match(logContent, /\[dispatch\]/)
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('drain() waits for loops, flushes ready replies, preserves binding/cursor/pending-reqs across same-binding upgrade', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-drain-upgrade-'))
    const sentWeixin: string[] = []
    let sendSeq = 0
    let polls = 0
    let answerSecondReady = false

    const makeBridge = () =>
      new WeixinBridgeService({
        stateDir: root,
        runOrca(args) {
          if (args[0] === 'bot' && args[1] === 'list') {
            return JSON.stringify({ result: { bots: [{ id: 'b1', name: 'Entry', agent: 'antigravity' }] } })
          }
          if (args[0] === 'terminal' && args[1] === 'list') {
            return JSON.stringify({
              result: { terminals: [{ handle: 'term_bridge', title: 'WeChat Bridge', connected: true }] }
            })
          }
          if (args[0] === 'orchestration' && args[1] === 'send') {
            sendSeq += 1
            return JSON.stringify({ result: { messageId: `msg_upgrade_${sendSeq}` } })
          }
          if (args[0] === 'orchestration' && args[1] === 'inbox') {
            const messages: Record<string, unknown>[] = [
              // First request is ready to be drained before shutdown
              {
                id: 'ans_1',
                type: 'status',
                thread_id: 'msg_upgrade_1',
                from_handle: 'bot:Entry',
                body: 'reply-before-upgrade',
                payload: JSON.stringify({ requestId: 'msg_upgrade_1', botAnswer: { from: 'Entry' } })
              }
            ]
            // Second request finishes only AFTER the upgraded worker starts
            if (answerSecondReady) {
              messages.push({
                id: 'ans_2',
                type: 'status',
                thread_id: 'msg_upgrade_2',
                from_handle: 'bot:Entry',
                body: 'reply-after-upgrade',
                payload: JSON.stringify({ requestId: 'msg_upgrade_2', botAnswer: { from: 'Entry' } })
              })
            }
            return JSON.stringify({ result: { messages } })
          }
          throw new Error(`Unexpected orca command: ${args.join(' ')}`)
        },
        async fetchFn(url, init) {
          if (String(url).endsWith('/getupdates')) {
            if (polls === 0) {
              polls++
              return Response.json({
                get_updates_buf: 'cursor-after-batch-1',
                msgs: [
                  {
                    message_id: 'u1',
                    from_user_id: 'owner',
                    message_type: 1,
                    context_token: 'ctx-u1',
                    item_list: [{ type: 1, text_item: { text: 'q1' } }]
                  },
                  {
                    message_id: 'u2',
                    from_user_id: 'owner',
                    message_type: 1,
                    context_token: 'ctx-u2',
                    item_list: [{ type: 1, text_item: { text: 'q2' } }]
                  }
                ]
              })
            }
            // Subsequent long-poll waits until aborted by stop()/drain()
            return await new Promise<Response>((_, reject) => {
              const sig = init?.signal
              if (sig?.aborted) {
                reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }))
                return
              }
              sig?.addEventListener(
                'abort',
                () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })),
                { once: true }
              )
            })
          }
          if (String(url).endsWith('/sendmessage')) {
            const { msg } = JSON.parse(String(init?.body))
            sentWeixin.push(msg.item_list[0].text_item.text)
          }
          return Response.json({ ret: 0 })
        }
      })

    const bridge1 = makeBridge()
    let bridge2: WeixinBridgeService | null = null
    try {
      bridge1.store.saveAccount({
        accountId: 'acc-upgrade',
        botToken: 'tok-upgrade',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge1.store.saveConfig({ routingMode: 'unified', entryBot: 'Entry', defaultBot: 'Entry' })

      await bridge1.start()
      const waitDispatch = Date.now() + 2000
      while (sendSeq < 2 && Date.now() < waitDispatch) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(sendSeq, 2)

      // Drain and stop worker #1: msg_upgrade_1 should be flushed before exit,
      // while msg_upgrade_2 stays persisted in pending-reqs.json alongside binding & cursor.
      const drainRes = await bridge1.drain({ timeoutMs: 120, pollIntervalMs: 50 })
      assert.equal(drainRes.snapshot.running, false)
      assert.deepEqual(sentWeixin, ['reply-before-upgrade'])
      assert.equal(drainRes.remainingPending.length, 1)
      assert.equal(drainRes.remainingPending[0].requestId, 'msg_upgrade_2')
      assert.equal(bridge1.store.getSyncBuf(), 'cursor-after-batch-1')
      assert.equal(bridge1.store.getAccount()?.botToken, 'tok-upgrade')
      assert.ok(fs.existsSync(drainRes.pendingReqsFile))

      // Simulate same-binding upgrade: start a brand-new worker instance against the same stateDir
      answerSecondReady = true
      bridge2 = makeBridge()
      assert.equal(bridge2.getPendingRequests().length, 1)
      await bridge2.start()

      const waitResume = Date.now() + 2000
      while ((sentWeixin.length < 2 || bridge2.getPendingRequests().length > 0) && Date.now() < waitResume) {
        await new Promise((r) => setTimeout(r, 20))
      }

      assert.deepEqual(sentWeixin, ['reply-before-upgrade', 'reply-after-upgrade'])
      assert.equal(bridge2.getPendingRequests().length, 0)
    } finally {
      await bridge1.dispose()
      if (bridge2) await bridge2.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('inbound quotes resolve inline text, inbound ids, outbound ids, svr_id, partial md5, and cache misses', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-quote-resolve-'))
    const prompts: string[] = []
    let promptSeq = 0
    const bots = [
      { id: 'b1', name: 'Entry', agent: 'antigravity' },
      { id: 'b2', name: 'Codex', agent: 'codex' }
    ]
    const outboundText = formatAgentsListReply({
      routingMode: 'unified',
      entryBot: 'Entry',
      defaultBot: 'Entry',
      bots
    })
    const outboundId = '7541194275067674248'
    const baselineId = '7541194223888647432'
    const partialSelected = '统一入口模式（入口：Entry，当前默认回答：Entry）'
    assert.ok(outboundText.includes(partialSelected))
    const partialMd5 = crypto.createHash('md5').update(partialSelected, 'utf-8').digest('hex')

    const batches: Array<Array<Record<string, unknown>>> = [
      [
        {
          message_id: baselineId,
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'ctx-a',
          item_list: [
            { type: 1, msg_id: 'v1:15338162902356707764', text_item: { text: '抓包测试A' } }
          ]
        },
        {
          message_id: '7541194223888647499',
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'ctx-b',
          item_list: [{ type: 1, text_item: { text: '/agents' } }]
        }
      ],
      [
        {
          message_id: '7541194350443398601',
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'ctx-1',
          item_list: [
            {
              type: 1,
              msg_id: 'v1:15485516251173917588',
              ref_msg: { message_item: { type: 0, msg_id: outboundId } },
              text_item: { text: '测试1引用mojo' }
            }
          ]
        },
        {
          message_id: '7541194350443398602',
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'ctx-2',
          item_list: [
            {
              type: 1,
              ref_msg: { message_item: { type: 0, msg_id: baselineId } },
              text_item: { text: '测试2引用自己' }
            }
          ]
        },
        {
          message_id: '7541194350443398603',
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'ctx-3',
          item_list: [
            {
              type: 1,
              ref_msg: {
                message_item: { type: 0, msg_id: outboundId },
                partial_text: {
                  start: partialSelected[0],
                  end: partialSelected[partialSelected.length - 1],
                  startindex: 0,
                  endindex: 0,
                  quotemd5: partialMd5
                }
              },
              text_item: { text: '测试3局部引用' }
            }
          ]
        },
        {
          message_id: '7541194350443398604',
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'ctx-4',
          item_list: [
            {
              type: 1,
              ref_msg: { svr_id: baselineId },
              text_item: { text: '测试4svr回退' }
            }
          ]
        },
        {
          message_id: '7541194350443398605',
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'ctx-5',
          item_list: [
            {
              type: 1,
              ref_msg: {
                title: '旧标题',
                message_item: { msg_id: outboundId, text_item: { text: '旧内联正文' } }
              },
              text_item: { text: '测试5内联优先' }
            }
          ]
        },
        {
          message_id: '7541194350443398606',
          from_user_id: 'owner',
          message_type: 1,
          context_token: 'ctx-6',
          item_list: [
            {
              type: 1,
              ref_msg: { message_item: { type: 0, msg_id: '9999999999999999999' } },
              text_item: { text: '测试6缓存未命中' }
            }
          ]
        }
      ]
    ]
    let pollIndex = 0
    const bridge = new WeixinBridgeService({
      stateDir: root,
      runOrca(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({ result: { bots } })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return JSON.stringify({
            result: { terminals: [{ handle: 'term_bridge', title: 'WeChat Bridge', connected: true }] }
          })
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          const bodyIdx = args.indexOf('--body-file')
          if (bodyIdx !== -1 && args[bodyIdx + 1]) {
            prompts.push(fs.readFileSync(args[bodyIdx + 1], 'utf-8'))
          }
          promptSeq += 1
          return JSON.stringify({ result: { messageId: `msg_quote_${promptSeq}` } })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return JSON.stringify({ result: { messages: [] } })
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      },
      async fetchFn(url, init) {
        if (String(url).endsWith('/getupdates')) {
          const msgs = batches[pollIndex] ?? []
          pollIndex += 1
          return Response.json({ msgs })
        }
        if (String(url).endsWith('/sendmessage')) {
          const { msg } = JSON.parse(String(init?.body))
          assert.equal(msg.item_list[0].text_item.text, outboundText)
          return new Response(`{"ret":0,"message_id":${outboundId}}`, { status: 200 })
        }
        return Response.json({ ret: 0 })
      }
    })

    try {
      bridge.store.saveAccount({
        accountId: 'acc-quote',
        botToken: 'tok-quote',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge.store.saveConfig({ routingMode: 'unified', entryBot: 'Entry', defaultBot: 'Entry' })

      await bridge.start()
      const deadline = Date.now() + 4000
      while (prompts.length < 7 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(prompts.length, 7)

      assert.equal(bridge.store.getQuoteCacheEntry(baselineId)?.text, '抓包测试A')
      assert.equal(bridge.store.getQuoteCacheEntry(baselineId)?.role, 'in')
      assert.equal(bridge.store.getQuoteCacheEntry('v1:15338162902356707764')?.text, '抓包测试A')
      assert.equal(bridge.store.getQuoteCacheEntry(outboundId)?.text, outboundText)
      assert.equal(bridge.store.getQuoteCacheEntry(outboundId)?.role, 'out')

      assert.match(prompts[0], /抓包测试A/)
      assert.ok(!prompts[0].includes('> 引用：'))
      assert.ok(prompts[1].includes(`> 引用：${outboundText}`), 'outbound serverMessageId should resolve')
      assert.ok(prompts[2].includes('> 引用：抓包测试A'), 'top-level inbound message_id should resolve')
      assert.ok(prompts[3].includes(`> 引用：${partialSelected}`), 'partial_text md5 should resolve')
      assert.ok(prompts[4].includes('> 引用：抓包测试A'), 'svr_id fallback should resolve')
      assert.ok(prompts[5].includes('> 引用：旧标题 | 旧内联正文'), 'inline quote should take priority')
      assert.ok(
        prompts[6].includes('> 引用：（未能从本地缓存还原被引用消息，id=9999999999999999999）'),
        'cache miss should emit fallback hint'
      )
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('long outbound replies cache every split chunk by serverMessageId', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-long-quote-'))
    const bots = Array.from({ length: 100 }, (_, i) => ({
      id: `b${i}`,
      name: `Bot${String(i).padStart(3, '0')}_${'x'.repeat(30)}`,
      agent: 'antigravity'
    }))
    const entryBot = bots[0].name
    const expectedReply = formatAgentsListReply({
      routingMode: 'unified',
      entryBot,
      defaultBot: entryBot,
      bots
    })
    const chunks = splitLongText(expectedReply)
    assert.ok(chunks.length >= 2)
    const ids = [
      '7541195000000000001',
      '7541195000000000002',
      '7541195000000000003',
      '7541195000000000004'
    ]
    const sentTexts: string[] = []
    let polls = 0
    const bridge = new WeixinBridgeService({
      stateDir: root,
      runOrca(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({ result: { bots } })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return JSON.stringify({
            result: { terminals: [{ handle: 'term_bridge', title: 'WeChat Bridge', connected: true }] }
          })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return JSON.stringify({ result: { messages: [] } })
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      },
      async fetchFn(url, init) {
        if (String(url).endsWith('/getupdates')) {
          if (polls++ === 0) {
            return Response.json({
              msgs: [
                {
                  message_id: '7541195000000000099',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx-long',
                  item_list: [{ type: 1, text_item: { text: '/agents' } }]
                }
              ]
            })
          }
          return Response.json({ msgs: [] })
        }
        if (String(url).endsWith('/sendmessage')) {
          const { msg } = JSON.parse(String(init?.body))
          const text = msg.item_list[0].text_item.text
          sentTexts.push(text)
          const id = ids[sentTexts.length - 1] ?? '7541195000000000009'
          return new Response(`{"ret":0,"message_id":${id}}`, { status: 200 })
        }
        return Response.json({ ret: 0 })
      }
    })

    try {
      bridge.store.saveAccount({
        accountId: 'acc-long',
        botToken: 'tok-long',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge.store.saveConfig({ routingMode: 'unified', entryBot, defaultBot: entryBot })

      await bridge.start()
      const deadline = Date.now() + 4000
      while (sentTexts.length < chunks.length && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(sentTexts.length, chunks.length)
      assert.deepEqual(sentTexts, chunks)
      for (let i = 0; i < chunks.length; i++) {
        const entry = bridge.store.getQuoteCacheEntry(ids[i])
        assert.ok(entry, `chunk ${i} should be cached under ${ids[i]}`)
        assert.equal(entry?.text, chunks[i])
        assert.equal(entry?.role, 'out')
      }
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('quote cache prunes expired entries and keeps at most the newest 2000', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-quote-retention-'))
  const store = new StateStore(root)
  try {
    const now = Date.now()
    const entries: QuoteCache = {
      expired: { role: 'in', text: 'old', ts: now - 31 * 24 * 3600_000 }
    }
    for (let i = 0; i < 2005; i++) {
      entries[`id-${i}`] = { role: 'in', text: `t${i}`, ts: now - (2005 - i) }
    }
    store.mergeQuoteCacheEntries(entries)
    const raw = JSON.parse(fs.readFileSync(path.join(root, 'quote-cache.json'), 'utf-8')) as QuoteCache
    assert.equal(store.getQuoteCacheEntry('expired'), null)
    assert.equal(Object.keys(raw).length, 2000)
    assert.equal(raw['id-2004']?.text, 't2004')
    assert.equal(raw['id-5']?.text, 't5')
    assert.equal(raw['id-4'], undefined)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('CLI send writes quote cache and concurrent CLI/plugin writers merge without losing entries', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-cli-quote-'))
  const received: Array<{ text: string; to: string }> = []
  let pendingResponses: Array<() => void> = []
  let markAllArrived: () => void = () => {}
  const allArrived = new Promise<void>((resolve) => {
    markAllArrived = resolve
  })
  let releaseClients: () => void = () => {}
  const clientsReleased = new Promise<void>((resolve) => {
    releaseClients = resolve
  })
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += String(chunk)
    })
    req.on('end', () => {
      try {
        if (String(req.url || '').includes('sendmessage')) {
          const payload = JSON.parse(body) as {
            msg?: { to_user_id?: string; item_list?: Array<{ text_item?: { text?: string } }> }
          }
          const text = String(payload.msg?.item_list?.[0]?.text_item?.text ?? '')
          received.push({ text, to: String(payload.msg?.to_user_id ?? '') })
          const id = text.includes('A')
            ? '7541196000000000001'
            : text.includes('B')
              ? '7541196000000000002'
              : '7541196000000000003'
          pendingResponses.push(() => {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end(`{"ret":0,"message_id":${id}}`)
          })
          if (pendingResponses.length === 3) {
            markAllArrived()
            void clientsReleased.then(() => {
              const batch = pendingResponses
              pendingResponses = []
              for (const respond of batch) respond()
            })
          }
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"ret":0}')
      } catch {
        res.writeHead(500)
        res.end('error')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const cliPath = path.resolve(__dirname, '../bin/orca-weixin.mjs')
  const runCli = (text: string) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [cliPath, 'send', '--to', 'owner', '--text', text],
        { env: { ...process.env, ORCA_WEIXIN_STATE_DIR: root }, timeout: 15_000 },
        (err, stdout, stderr) => {
          const rawCode = (err as { code?: unknown } | null)?.code
          resolve({
            code: err ? (typeof rawCode === 'number' ? rawCode : 1) : 0,
            stdout: String(stdout),
            stderr: String(stderr)
          })
        }
      )
    })

  try {
    fs.writeFileSync(
      path.join(root, 'account.json'),
      JSON.stringify({
        accountId: 'acc-cli',
        botToken: 'tok-cli',
        ownerUserId: 'owner',
        baseUrl: `http://127.0.0.1:${port}`,
        cdnBaseUrl: '',
        savedAt: ''
      })
    )
    const cliPromises = [runCli('msgA'), runCli('msgB'), runCli('msgC')]
    await allArrived
    const store = new StateStore(root)
    const bindingId = quoteCacheBindingId({ accountId: 'acc-cli', savedAt: '' })
    let markPluginStarted: () => void = () => {}
    const pluginStarted = new Promise<void>((resolve) => {
      markPluginStarted = resolve
    })
    const pluginWrites = (async () => {
      markPluginStarted()
      for (let i = 0; i < 30; i++) {
        const batch: QuoteCache = Object.create(null)
        batch[`plugin-${i}`] = { role: 'in', text: `plugin msg ${i}`, ts: Date.now() }
        store.mergeQuoteCacheEntries(batch, { bindingId })
        await new Promise((r) => setTimeout(r, 1))
      }
    })()
    await pluginStarted
    // Release the three CLI responses while plugin writes are running to force claim contention.
    releaseClients()
    const results = await Promise.all([...cliPromises, pluginWrites])
    for (const result of results.slice(0, 3)) {
      const cliResult = result as { code: number; stderr: string }
      assert.equal(cliResult.code, 0, cliResult.stderr)
    }
    const cache = JSON.parse(fs.readFileSync(path.join(root, 'quote-cache.json'), 'utf-8')) as Record<
      string,
      { role?: string; text?: string; bindingId?: string }
    >
    assert.equal(cache['7541196000000000001']?.role, 'out')
    assert.equal(cache['7541196000000000001']?.text, 'msgA')
    assert.equal(cache['7541196000000000002']?.text, 'msgB')
    assert.equal(cache['7541196000000000003']?.text, 'msgC')
    assert.equal(cache['7541196000000000001']?.bindingId, bindingId)
    for (let i = 0; i < 30; i++) {
      assert.equal(cache[`plugin-${i}`]?.text, `plugin msg ${i}`)
    }
    assert.equal(received.length, 3)
  } finally {
    await new Promise<void>((resolve) => {
      ;(server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.()
      server.close(() => resolve())
    })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('partial quote reconstruction failure never forwards unselected full text', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-partial-safe-'))
    const prompts: string[] = []
    const fullText = '第一段绝密内容，第二段隐私文本。'
    const spaceText = '前文 后文'
    const repeatedText = '甲'.repeat(210)
    const bracketText = '[A]SECRET[B]'
    let polls = 0
    const bridge = new WeixinBridgeService({
      stateDir: root,
      runOrca(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({ result: { bots: [{ id: 'b1', name: 'Entry', agent: 'antigravity' }] } })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return JSON.stringify({
            result: { terminals: [{ handle: 'term_bridge', title: 'WeChat Bridge', connected: true }] }
          })
        }
        if (args[0] === 'orchestration' && args[1] === 'send') {
          const bodyIdx = args.indexOf('--body-file')
          if (bodyIdx !== -1 && args[bodyIdx + 1]) {
            prompts.push(fs.readFileSync(args[bodyIdx + 1], 'utf-8'))
          }
          return JSON.stringify({ result: { messageId: `msg_partial_${prompts.length}` } })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return JSON.stringify({ result: { messages: [] } })
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      },
      async fetchFn(url) {
        if (String(url).endsWith('/getupdates')) {
          if (polls++ === 0) {
            return Response.json({
              msgs: [
                {
                  message_id: '7541198000000000001',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx',
                  item_list: [
                    {
                      type: 1,
                      ref_msg: {
                        message_item: { msg_id: 'id-full' },
                        partial_text: {
                          start: '第',
                          end: '，',
                          startindex: 0,
                          endindex: 0,
                          quotemd5: '00000000000000000000000000000000'
                        }
                      },
                      text_item: { text: '局部md5不匹配' }
                    }
                  ]
                },
                {
                  message_id: '7541198000000000002',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx',
                  item_list: [
                    {
                      type: 1,
                      ref_msg: {
                        message_item: { msg_id: 'id-space' },
                        partial_text: {
                          start: ' ',
                          end: ' ',
                          startindex: 0,
                          endindex: 0,
                          quotemd5: crypto.createHash('md5').update(' ', 'utf-8').digest('hex')
                        }
                      },
                      text_item: { text: '局部纯空白' }
                    }
                  ]
                },
                {
                  message_id: '7541198000000000003',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx',
                  item_list: [
                    {
                      type: 1,
                      ref_msg: {
                        message_item: { msg_id: 'id-rep' },
                        partial_text: {
                          start: '甲',
                          end: '甲',
                          startindex: 0,
                          endindex: 0,
                          quotemd5: '00000000000000000000000000000000'
                        }
                      },
                      text_item: { text: '局部候选耗尽' }
                    }
                  ]
                },
                {
                  message_id: '7541198000000000004',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx',
                  item_list: [
                    {
                      type: 1,
                      ref_msg: { message_item: { msg_id: 'id-full' }, partial_text: {} },
                      text_item: { text: '空partial对象' }
                    }
                  ]
                },
                {
                  message_id: '7541198000000000005',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx',
                  item_list: [
                    {
                      type: 1,
                      ref_msg: {
                        message_item: { msg_id: 'id-full' },
                        partial_text: { unknown: 'field' }
                      },
                      text_item: { text: '未知partial字段' }
                    }
                  ]
                },
                {
                  message_id: '7541198000000000006',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx',
                  item_list: [
                    {
                      type: 1,
                      ref_msg: { message_item: { msg_id: 'id-full' }, partial_text: 'bad-type' },
                      text_item: { text: '错误类型partial' }
                    }
                  ]
                },
                {
                  message_id: '7541198000000000007',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx',
                  item_list: [
                    {
                      type: 1,
                      ref_msg: { message_item: { msg_id: 'id-full' }, partial_text: null },
                      text_item: { text: 'null partial' }
                    }
                  ]
                },
                {
                  message_id: '7541198000000000008',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx',
                  item_list: [
                    {
                      type: 1,
                      ref_msg: {
                        message_item: { msg_id: 'id-brackets' },
                        partial_text: {
                          start: '[',
                          end: ']',
                          startindex: 0,
                          endindex: 12
                        }
                      },
                      text_item: { text: '整数索引多候选' }
                    }
                  ]
                }
              ]
            })
          }
          return Response.json({ msgs: [] })
        }
        return Response.json({ ret: 0 })
      }
    })
    try {
      bridge.store.saveAccount({
        accountId: 'acc-safe',
        botToken: 'tok-safe',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge.store.saveConfig({ routingMode: 'unified', entryBot: 'Entry', defaultBot: 'Entry' })
      const seed: QuoteCache = Object.create(null)
      seed['id-full'] = { role: 'in', text: fullText, ts: Date.now() }
      seed['id-space'] = { role: 'in', text: spaceText, ts: Date.now() }
      seed['id-rep'] = { role: 'in', text: repeatedText, ts: Date.now() }
      seed['id-brackets'] = { role: 'in', text: bracketText, ts: Date.now() }
      bridge.store.mergeQuoteCacheEntries(seed)
      await bridge.start()
      const deadline = Date.now() + 4000
      while (prompts.length < 8 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(prompts.length, 8)
      assert.ok(prompts[0].includes('> 引用：（未能还原被引用的局部内容，id=id-full）'))
      assert.ok(prompts[1].includes('> 引用：（未能还原被引用的局部内容，id=id-space）'))
      assert.ok(prompts[2].includes('> 引用：（未能还原被引用的局部内容，id=id-rep）'))
      for (let i = 3; i <= 6; i++) {
        assert.ok(prompts[i].includes('> 引用：（未能还原被引用的局部内容，id=id-full）'))
      }
      assert.ok(prompts[7].includes('> 引用：（未能还原被引用的局部内容，id=id-brackets）'))
      for (const prompt of prompts) {
        assert.ok(!prompt.includes('绝密'), 'must not leak unselected full text')
        assert.ok(!prompt.includes('前文'), 'whitespace-only selection must not fall back to full text')
        assert.ok(!prompt.includes('甲甲'), 'candidate exhaustion must not fall back to full text')
        assert.ok(!prompt.includes('SECRET'), 'ambiguous integer-index quote must not leak full text')
      }
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('outbound split failure still caches chunks accepted before the failure', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-split-fail-'))
    const bots = Array.from({ length: 100 }, (_, i) => ({
      id: `b${i}`,
      name: `Bot${String(i).padStart(3, '0')}_${'x'.repeat(30)}`,
      agent: 'antigravity'
    }))
    const entryBot = bots[0].name
    const expectedReply = formatAgentsListReply({
      routingMode: 'unified',
      entryBot,
      defaultBot: entryBot,
      bots
    })
    const chunks = splitLongText(expectedReply)
    assert.ok(chunks.length >= 2)
    let polls = 0
    let sendAttempts = 0
    const bridge = new WeixinBridgeService({
      stateDir: root,
      runOrca(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({ result: { bots } })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return JSON.stringify({
            result: { terminals: [{ handle: 'term_bridge', title: 'WeChat Bridge', connected: true }] }
          })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return JSON.stringify({ result: { messages: [] } })
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      },
      async fetchFn(url) {
        if (String(url).endsWith('/getupdates')) {
          if (polls++ === 0) {
            return Response.json({
              msgs: [
                {
                  message_id: '7541199000000000099',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx-split-fail',
                  item_list: [{ type: 1, text_item: { text: '/agents' } }]
                }
              ]
            })
          }
          return Response.json({ msgs: [] })
        }
        if (String(url).endsWith('/sendmessage')) {
          sendAttempts += 1
          if (sendAttempts === 1) {
            return new Response('{"ret":0,"message_id":7541199000000000011}', { status: 200 })
          }
          return new Response('server failure', { status: 500 })
        }
        return Response.json({ ret: 0 })
      }
    })
    try {
      bridge.store.saveAccount({
        accountId: 'acc-split-fail',
        botToken: 'tok-split-fail',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: ''
      })
      bridge.store.saveConfig({ routingMode: 'unified', entryBot, defaultBot: entryBot })
      await bridge.start()
      const deadline = Date.now() + 4000
      while (
        (sendAttempts < 2 || !bridge.store.getQuoteCacheEntry('7541199000000000011')) &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.ok(sendAttempts >= 2)
      assert.equal(bridge.store.getQuoteCacheEntry('7541199000000000011')?.text, chunks[0])
      assert.equal(bridge.store.getQuoteCacheEntry('7541199000000000012'), null)
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('quote cache recovers claims/scans safely, preserves history on read errors, and binds/clears by account', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-quote-lock-'))
  const store = new StateStore(root)
  const claimsDir = path.join(root, 'quote-cache.claims')
  const cachePath = path.join(root, 'quote-cache.json')
  try {
    fs.mkdirSync(claimsDir, { recursive: true })

    // A claim owned by a dead process is recovered instead of deadlocking writers.
    const deadChild = spawnSync(process.execPath, ['-e', ''], { stdio: 'ignore' })
    const deadPid = typeof deadChild.pid === 'number' && deadChild.pid > 0 ? deadChild.pid : 999999
    const deadClaimPath = path.join(claimsDir, `claim-dead-${deadPid}.json`)
    fs.writeFileSync(
      deadClaimPath,
      JSON.stringify({ id: `dead-${deadPid}`, pid: deadPid, choosing: false, number: 1, ts: Date.now() })
    )
    const batchA: QuoteCache = Object.create(null)
    batchA['entry-a'] = { role: 'in', text: 'alpha', ts: Date.now() }
    store.mergeQuoteCacheEntries(batchA)
    assert.equal(store.getQuoteCacheEntry('entry-a')?.text, 'alpha')
    assert.equal(fs.existsSync(deadClaimPath), false)

    // A live claim is never stolen: writers wait, time out and skip instead of corrupting.
    const liveClaimPath = path.join(claimsDir, 'claim-live-test.json')
    fs.writeFileSync(
      liveClaimPath,
      JSON.stringify({ id: 'live-test', pid: process.pid, choosing: false, number: 1, ts: Date.now() })
    )
    const batchBlocked: QuoteCache = Object.create(null)
    batchBlocked['entry-blocked'] = { role: 'in', text: 'blocked', ts: Date.now() }
    store.mergeQuoteCacheEntries(batchBlocked)
    assert.equal(store.getQuoteCacheEntry('entry-blocked'), null)
    assert.equal(fs.existsSync(liveClaimPath), true)
    fs.unlinkSync(liveClaimPath)
    store.mergeQuoteCacheEntries(batchBlocked)
    assert.equal(store.getQuoteCacheEntry('entry-blocked')?.text, 'blocked')

    // A claim far beyond any critical-section lifetime (e.g. PID reuse) is recovered.
    const ancientClaimPath = path.join(claimsDir, 'claim-ancient.json')
    fs.writeFileSync(
      ancientClaimPath,
      JSON.stringify({
        id: 'ancient',
        pid: process.pid,
        choosing: false,
        number: 1,
        ts: Date.now() - 11 * 60_000
      })
    )
    const batchAncient: QuoteCache = Object.create(null)
    batchAncient['entry-ancient'] = { role: 'in', text: 'ancient-ok', ts: Date.now() }
    store.mergeQuoteCacheEntries(batchAncient)
    assert.equal(store.getQuoteCacheEntry('entry-ancient')?.text, 'ancient-ok')
    assert.equal(fs.existsSync(ancientClaimPath), false)

    // Claim scan error (unreadable claim path) must abort merge, never treat claims dir as idle.
    const unreadableClaimPath = path.join(claimsDir, 'claim-unreadable.json')
    fs.mkdirSync(unreadableClaimPath)
    const batchScanFail: QuoteCache = Object.create(null)
    batchScanFail['entry-scan-fail'] = { role: 'in', text: 'scan-fail', ts: Date.now() }
    store.mergeQuoteCacheEntries(batchScanFail)
    assert.equal(store.getQuoteCacheEntry('entry-scan-fail'), null)
    fs.rmdirSync(unreadableClaimPath)
    store.mergeQuoteCacheEntries(batchScanFail)
    assert.equal(store.getQuoteCacheEntry('entry-scan-fail')?.text, 'scan-fail')

    // Corrupt cache JSON is preserved for recovery before starting a fresh cache.
    fs.writeFileSync(cachePath, '{broken')
    const batchCorrupt: QuoteCache = Object.create(null)
    batchCorrupt['entry-after-corrupt'] = { role: 'in', text: 'recovered', ts: Date.now() }
    store.mergeQuoteCacheEntries(batchCorrupt)
    assert.equal(store.getQuoteCacheEntry('entry-after-corrupt')?.text, 'recovered')
    const backups = fs.readdirSync(root).filter((name) => name.startsWith('quote-cache.json.corrupt-'))
    assert.equal(backups.length, 1)
    assert.equal(fs.readFileSync(path.join(root, backups[0]), 'utf-8'), '{broken')

    // Genuine transient read error: history bytes must stay untouched and no backup appears.
    const historyBatch: QuoteCache = Object.create(null)
    historyBatch['entry-history'] = { role: 'in', text: 'history', ts: Date.now() }
    store.mergeQuoteCacheEntries(historyBatch)
    const beforeBytes = fs.readFileSync(cachePath)
    const backupsBefore = fs
      .readdirSync(root)
      .filter((name) => name.startsWith('quote-cache.json.corrupt-')).length
    const realReadFileSync = fs.readFileSync
    let injected = false
    const fsMutable = fs as unknown as { readFileSync: typeof fs.readFileSync }
    fsMutable.readFileSync = ((...args: Parameters<typeof fs.readFileSync>) => {
      const target = String(args[0])
      if (!injected && target.endsWith('quote-cache.json')) {
        injected = true
        throw Object.assign(new Error('injected EACCES'), { code: 'EACCES' })
      }
      return (realReadFileSync as (...a: unknown[]) => unknown)(...args)
    }) as typeof fs.readFileSync
    try {
      const batchSkip: QuoteCache = Object.create(null)
      batchSkip['entry-skip'] = { role: 'in', text: 'skip', ts: Date.now() }
      store.mergeQuoteCacheEntries(batchSkip)
    } finally {
      fsMutable.readFileSync = realReadFileSync
    }
    assert.equal(injected, true)
    assert.deepEqual(fs.readFileSync(cachePath), beforeBytes)
    assert.equal(store.getQuoteCacheEntry('entry-skip'), null)
    assert.equal(store.getQuoteCacheEntry('entry-history')?.text, 'history')
    assert.equal(
      fs.readdirSync(root).filter((name) => name.startsWith('quote-cache.json.corrupt-')).length,
      backupsBefore
    )

    // Bind writes to the current account login binding.
    const accountA = {
      accountId: 'acc-A',
      botToken: 'tok-A',
      ownerUserId: 'owner',
      baseUrl: 'https://example.invalid',
      cdnBaseUrl: '',
      savedAt: 't1'
    }
    const accountB = {
      accountId: 'acc-B',
      botToken: 'tok-B',
      ownerUserId: 'owner',
      baseUrl: 'https://example.invalid',
      cdnBaseUrl: '',
      savedAt: 't2'
    }
    const bindingA = quoteCacheBindingId(accountA)
    const bindingB = quoteCacheBindingId(accountB)
    store.saveAccount(accountA)
    assert.equal(store.getQuoteCacheEntry('entry-history'), null)
    assert.deepEqual(
      fs.readdirSync(root).filter((name) => name.startsWith('quote-cache.json.corrupt-')),
      []
    )
    const batchBoundA: QuoteCache = Object.create(null)
    batchBoundA['entry-A'] = { role: 'in', text: 'bound A', ts: Date.now() }
    store.mergeQuoteCacheEntries(batchBoundA, { bindingId: bindingA })
    assert.equal(store.getQuoteCacheEntry('entry-A')?.text, 'bound A')

    // Account switch clears old text; a delayed old-account write is rejected.
    store.saveAccount(accountB)
    assert.equal(store.getQuoteCacheEntry('entry-A'), null)
    const delayedOld: QuoteCache = Object.create(null)
    delayedOld['entry-old-late'] = { role: 'in', text: 'old late', ts: Date.now() }
    store.mergeQuoteCacheEntries(delayedOld, { bindingId: bindingA })
    assert.equal(store.getQuoteCacheEntry('entry-old-late'), null)
    assert.equal(fs.existsSync(cachePath), false)
    const batchBoundB: QuoteCache = Object.create(null)
    batchBoundB['entry-B'] = { role: 'in', text: 'bound B', ts: Date.now() }
    store.mergeQuoteCacheEntries(batchBoundB, { bindingId: bindingB })
    assert.equal(store.getQuoteCacheEntry('entry-B')?.text, 'bound B')
    const rawBound = JSON.parse(fs.readFileSync(cachePath, 'utf-8')) as QuoteCache
    assert.equal(rawBound['entry-B']?.bindingId, bindingB)

    // Logout clears cache; in-flight/stale writes with the old binding are rejected.
    store.clearAccount()
    assert.equal(store.getQuoteCacheEntry('entry-B'), null)
    assert.equal(fs.existsSync(cachePath), false)
    store.mergeQuoteCacheEntries(batchBoundB, { bindingId: bindingB })
    assert.equal(store.getQuoteCacheEntry('entry-B'), null)
    assert.equal(fs.existsSync(cachePath), false)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('CLI caches accepted chunks and text before a later chunk or attachment failure, and logout clears cache', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-cli-fail-'))
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += String(chunk)
    })
    req.on('end', () => {
      try {
        if (String(req.url || '').includes('sendmessage')) {
          const payload = JSON.parse(body) as {
            msg?: { item_list?: Array<{ text_item?: { text?: string } }> }
          }
          const text = String(payload.msg?.item_list?.[0]?.text_item?.text ?? '')
          if (text.startsWith('甲')) {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end('{"ret":0,"message_id":7541197000000000001}')
            return
          }
          if (text.startsWith('乙')) {
            res.writeHead(500)
            res.end('chunk failure')
            return
          }
          if (text === 'msgAttach') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end('{"ret":0,"message_id":7541197000000000003}')
            return
          }
          if (text === 'msgSkipped') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end('{"ret":0,"message_id":7541197000000000004}')
            return
          }
          if (text === 'msgAfterRecovery') {
            res.writeHead(200, { 'Content-Type': 'application/json' })
            res.end('{"ret":0,"message_id":7541197000000000005}')
            return
          }
          res.writeHead(500)
          res.end('unexpected')
          return
        }
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end('{"ret":0}')
      } catch {
        res.writeHead(500)
        res.end('error')
      }
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const cliPath = path.resolve(__dirname, '../bin/orca-weixin.mjs')
  const runCliArgs = (args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [cliPath, ...args],
        { env: { ...process.env, ORCA_WEIXIN_STATE_DIR: root }, timeout: 15_000 },
        (err, stdout, stderr) => {
          const rawCode = (err as { code?: unknown } | null)?.code
          resolve({
            code: err ? (typeof rawCode === 'number' ? rawCode : 1) : 0,
            stdout: String(stdout),
            stderr: String(stderr)
          })
        }
      )
    })

  try {
    fs.writeFileSync(
      path.join(root, 'account.json'),
      JSON.stringify({
        accountId: 'acc-cli-fail',
        botToken: 'tok-cli-fail',
        ownerUserId: 'owner',
        baseUrl: `http://127.0.0.1:${port}`,
        cdnBaseUrl: '',
        savedAt: ''
      })
    )
    const longTextPath = path.join(root, 'long.txt')
    fs.writeFileSync(longTextPath, '甲'.repeat(3600) + '乙'.repeat(80))

    const chunkFail = await runCliArgs(['send', '--to', 'owner', '--text-file', longTextPath])
    assert.notEqual(chunkFail.code, 0)
    let cache = JSON.parse(fs.readFileSync(path.join(root, 'quote-cache.json'), 'utf-8')) as Record<
      string,
      { text?: string }
    >
    assert.equal(cache['7541197000000000001']?.text, '甲'.repeat(3600))
    assert.equal(cache['7541197000000000002'], undefined)

    const attachFail = await runCliArgs([
      'send',
      '--to',
      'owner',
      '--text',
      'msgAttach',
      '--file',
      path.join(root, 'missing.bin')
    ])
    assert.notEqual(attachFail.code, 0)
    cache = JSON.parse(fs.readFileSync(path.join(root, 'quote-cache.json'), 'utf-8')) as Record<
      string,
      { text?: string }
    >
    assert.equal(cache['7541197000000000003']?.text, 'msgAttach')
    assert.equal(cache['7541197000000000001']?.text, '甲'.repeat(3600))

    // CLI must also abort its cache write when the claim scan fails (unreadable claim path).
    const claimsDir = path.join(root, 'quote-cache.claims')
    fs.mkdirSync(claimsDir, { recursive: true })
    const unreadableClaimPath = path.join(claimsDir, 'claim-unreadable.json')
    fs.mkdirSync(unreadableClaimPath)
    const skipped = await runCliArgs(['send', '--to', 'owner', '--text', 'msgSkipped'])
    assert.equal(skipped.code, 0, skipped.stderr)
    cache = JSON.parse(fs.readFileSync(path.join(root, 'quote-cache.json'), 'utf-8')) as Record<
      string,
      { text?: string }
    >
    assert.equal(cache['7541197000000000004'], undefined)
    assert.equal(cache['7541197000000000001']?.text, '甲'.repeat(3600))
    fs.rmdirSync(unreadableClaimPath)
    const recovered = await runCliArgs(['send', '--to', 'owner', '--text', 'msgAfterRecovery'])
    assert.equal(recovered.code, 0, recovered.stderr)
    cache = JSON.parse(fs.readFileSync(path.join(root, 'quote-cache.json'), 'utf-8')) as Record<
      string,
      { text?: string }
    >
    assert.equal(cache['7541197000000000005']?.text, 'msgAfterRecovery')

    const logout = await runCliArgs(['logout'])
    assert.equal(logout.code, 0, logout.stderr)
    assert.equal(fs.existsSync(path.join(root, 'quote-cache.json')), false)
  } finally {
    await new Promise<void>((resolve) => {
      ;(server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.()
      server.close(() => resolve())
    })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('delayed outbound response after account switch is rejected from quote cache', async () => {
  await withUnsetTerminalHandle(async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-delayed-quote-'))
    const outboundId = '7541199100000000011'
    let markSendStarted: () => void = () => {}
    const sendStarted = new Promise<void>((resolve) => {
      markSendStarted = resolve
    })
    let resolveSend: (response: Response) => void = () => {}
    const delayedResponse = new Promise<Response>((resolve) => {
      resolveSend = resolve
    })
    let polls = 0
    const bridge = new WeixinBridgeService({
      stateDir: root,
      runOrca(args) {
        if (args[0] === 'bot' && args[1] === 'list') {
          return JSON.stringify({ result: { bots: [{ id: 'b1', name: 'Entry', agent: 'antigravity' }] } })
        }
        if (args[0] === 'terminal' && args[1] === 'list') {
          return JSON.stringify({
            result: { terminals: [{ handle: 'term_bridge', title: 'WeChat Bridge', connected: true }] }
          })
        }
        if (args[0] === 'orchestration' && args[1] === 'inbox') {
          return JSON.stringify({ result: { messages: [] } })
        }
        throw new Error(`Unexpected orca command: ${args.join(' ')}`)
      },
      async fetchFn(url) {
        if (String(url).endsWith('/getupdates')) {
          if (polls++ === 0) {
            return Response.json({
              msgs: [
                {
                  message_id: '7541199100000000099',
                  from_user_id: 'owner',
                  message_type: 1,
                  context_token: 'ctx-delay',
                  item_list: [{ type: 1, text_item: { text: '/agents' } }]
                }
              ]
            })
          }
          return Response.json({ msgs: [] })
        }
        if (String(url).endsWith('/sendmessage')) {
          markSendStarted()
          return await delayedResponse
        }
        return Response.json({ ret: 0 })
      }
    })
    try {
      bridge.store.saveAccount({
        accountId: 'acc-old',
        botToken: 'tok-old',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: 't-old'
      })
      bridge.store.saveConfig({ routingMode: 'unified', entryBot: 'Entry', defaultBot: 'Entry' })
      await bridge.start()
      await sendStarted
      // Switch account while the old-account sendmessage response is still in flight.
      bridge.store.saveAccount({
        accountId: 'acc-new',
        botToken: 'tok-new',
        ownerUserId: 'owner',
        baseUrl: 'https://example.invalid',
        cdnBaseUrl: '',
        savedAt: 't-new'
      })
      resolveSend(new Response(`{"ret":0,"message_id":${outboundId}}`, { status: 200 }))
      const deadline = Date.now() + 3000
      while (
        !bridge.store.getActivity(50).some((entry) => entry.direction === 'outbound' && entry.botName === 'Command') &&
        Date.now() < deadline
      ) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(bridge.store.getQuoteCacheEntry(outboundId), null)
      assert.equal(fs.existsSync(path.join(root, 'quote-cache.json')), false)
      assert.equal(bridge.store.getAccount()?.accountId, 'acc-new')
    } finally {
      await bridge.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})

test('CLI delayed send response after account switch is rejected from quote cache', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'weixin-cli-delay-'))
  let markArrived: () => void = () => {}
  const arrived = new Promise<void>((resolve) => {
    markArrived = resolve
  })
  let releaseResponse: () => void = () => {}
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve
  })
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (chunk) => {
      body += String(chunk)
    })
    req.on('end', () => {
      if (String(req.url || '').includes('sendmessage')) {
        markArrived()
        void responseGate.then(() => {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end('{"ret":0,"message_id":7541199200000000011}')
        })
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"ret":0}')
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  const port = typeof address === 'object' && address ? address.port : 0
  const cliPath = path.resolve(__dirname, '../bin/orca-weixin.mjs')
  try {
    fs.writeFileSync(
      path.join(root, 'account.json'),
      JSON.stringify({
        accountId: 'acc-cli-old',
        botToken: 'tok-old',
        ownerUserId: 'owner',
        baseUrl: `http://127.0.0.1:${port}`,
        cdnBaseUrl: '',
        savedAt: 't-old'
      })
    )
    const cliRun = new Promise<{ code: number; stderr: string }>((resolve) => {
      execFile(
        process.execPath,
        [cliPath, 'send', '--to', 'owner', '--text', 'delayedMessage'],
        { env: { ...process.env, ORCA_WEIXIN_STATE_DIR: root }, timeout: 15_000 },
        (err, _stdout, stderr) => {
          const rawCode = (err as { code?: unknown } | null)?.code
          resolve({ code: err ? (typeof rawCode === 'number' ? rawCode : 1) : 0, stderr: String(stderr) })
        }
      )
    })
    await arrived
    // Switch account before the in-flight sendmessage response arrives.
    fs.writeFileSync(
      path.join(root, 'account.json'),
      JSON.stringify({
        accountId: 'acc-cli-new',
        botToken: 'tok-new',
        ownerUserId: 'owner',
        baseUrl: `http://127.0.0.1:${port}`,
        cdnBaseUrl: '',
        savedAt: 't-new'
      })
    )
    releaseResponse()
    const result = await cliRun
    assert.equal(result.code, 0, result.stderr)
    assert.equal(fs.existsSync(path.join(root, 'quote-cache.json')), false)
  } finally {
    await new Promise<void>((resolve) => {
      ;(server as http.Server & { closeAllConnections?: () => void }).closeAllConnections?.()
      server.close(() => resolve())
    })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

