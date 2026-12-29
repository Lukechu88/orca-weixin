import { afterEach, assert, mockHost, mount, test, type TestPanel } from 'orca/testing'
import * as panelModule from './panel'
import type { WeixinSnapshot } from './protocol'

let view: TestPanel | undefined

afterEach(async () => {
  if (view) {
    await view.unmount()
    view = undefined
  }
})

function baseSnapshot(overrides: Partial<WeixinSnapshot> = {}): WeixinSnapshot {
  return {
    connectionState: 'unbound',
    bound: false,
    running: false,
    botId: null,
    maskedOwnerUserId: null,
    baseUrl: 'https://ilinkai.weixin.qq.com',
    savedAt: null,
    lastError: null,
    stateDir: '~/.orca-weixin',
    qr: {
      active: false,
      status: 'idle',
      message: '',
      qrcodeUrl: '',
      imagePath: '',
      unicodeQr: '',
      svgQr: '',
      startedAt: 0,
      needsVerifyCode: false,
      verifyError: null
    },
    config: {
      routingMode: 'unified',
      entryBot: 'WeChat-Bot',
      defaultBot: 'WeChat-Bot',
      autoStart: false,
      sessionPolicy: {
        idleMinutes: 60,
        maxMessages: 30,
        dailyResetHour: 4,
        allowManualReset: true
      }
    },
    bots: [
      { id: 'b1', name: 'WeChat-Bot', agent: 'claude' },
      { id: 'b2', name: 'Codex', agent: 'codex' },
      { id: 'b3', name: 'Grok', agent: 'grok' }
    ],
    activity: [],
    ...overrides
  }
}

test('panel drives QR generation, verify code submission, and live scan state updates', async () => {
  let state = baseSnapshot()
  let submittedCode = ''

  const host = mockHost({
    requests: {
      'weixin.snapshot': () => state,
      'weixin.qr.generate': () => {
        state = baseSnapshot({
          connectionState: 'qr_waiting',
          qr: {
            active: true,
            status: 'wait',
            message: '请使用手机微信扫描上方二维码',
            qrcodeUrl: 'https://liteapp.weixin.qq.com/q/demo',
            imagePath: 'assets/qr-demo.png',
            unicodeQr: '██▀▀██',
            svgQr: '<svg></svg>',
            startedAt: Date.now(),
            needsVerifyCode: false,
            verifyError: null
          }
        })
        return state
      },
      'weixin.qr.verify': ({ code }) => {
        submittedCode = code
        state = baseSnapshot({
          connectionState: 'connected',
          bound: true,
          running: true,
          botId: 'bot_live_99',
          maskedOwnerUserId: 'wxid***123@im.wechat'
        })
        return state
      }
    }
  })

  view = await mount(panelModule, { host })
  assert.ok(view.find({ text: '未绑定微信' }))

  await view.press({ text: '生成微信扫码二维码' })
  assert.ok(view.find({ text: '等待扫码确认' }))
  assert.ok(view.find({ type: 'Image' }))

  // Worker pushes need_verifycode event
  await view.post(
    'weixin.state',
    baseSnapshot({
      connectionState: 'qr_verify_code',
      qr: {
        active: true,
        status: 'need_verifycode',
        message: '请在下方输入手机微信上显示的配对数字',
        qrcodeUrl: 'https://liteapp.weixin.qq.com/q/demo',
        imagePath: 'assets/qr-demo.png',
        unicodeQr: '██▀▀██',
        svgQr: '<svg></svg>',
        startedAt: Date.now(),
        needsVerifyCode: true,
        verifyError: null
      }
    })
  )

  await view.type({ label: '手机微信配对验证码' }, '5678')
  await view.press({ text: '提交验证码' })

  assert.equal(submittedCode, '5678')
  assert.ok(view.find({ text: '已连接 · 监听中' }))
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('panel switches routing mode, picks bots, clears activity, and confirms logout', async () => {
  let state = baseSnapshot({
    connectionState: 'connected',
    bound: true,
    running: true,
    botId: 'bot_123',
    maskedOwnerUserId: 'wxid***789@im.wechat',
    activity: [
      {
        id: 'a1',
        timestamp: Date.now() - 5000,
        direction: 'inbound',
        botName: 'Codex',
        snippet: '@codex 运行测试',
        status: 'ok'
      }
    ]
  })
  const configCalls: unknown[] = []
  let loggedOut = false

  const host = mockHost({
    requests: {
      'weixin.snapshot': () => state,
      'weixin.config.update': (input) => {
        configCalls.push(input)
        state = {
          ...state,
          config: {
            ...state.config,
            ...input,
            sessionPolicy: { ...state.config.sessionPolicy, ...input.sessionPolicy }
          }
        }
        return state
      },
      'weixin.activity.clear': () => {
        state = { ...state, activity: [] }
        return state
      },
      'weixin.account.logout': () => {
        loggedOut = true
        state = baseSnapshot()
        return state
      }
    }
  })

  view = await mount(panelModule, { host })
  assert.ok(view.find({ text: '已连接 · 监听中' }))
  assert.ok(view.find({ text: /1 条记录/ }))

  // Switch routing mode to direct and pick default reply bot
  await view.select({ label: '消息路由模式' }, 'direct')
  assert.equal(state.config.routingMode, 'direct')
  await view.select({ label: '默认回答 Bot (Default Reply Bot)' }, 'Codex')
  assert.equal(state.config.defaultBot, 'Codex')

  // Clear activity log
  await view.press({ text: '清空记录' })
  assert.equal(state.activity.length, 0)
  assert.ok(view.find({ type: 'EmptyState' }))

  // Two-step logout confirmation
  await view.press({ text: '退出绑定' })
  assert.ok(view.find({ text: '确认退出绑定' }))
  await view.press({ text: '确认退出绑定' })
  assert.equal(loggedOut, true)
  assert.ok(view.find({ text: '未绑定微信' }))

  assert.ok(configCalls.length >= 1)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('panel shows session policy only in direct mode and sends single-field partial updates', async () => {
  let state = baseSnapshot()
  const configCalls: unknown[] = []
  const host = mockHost({
    requests: {
      'weixin.snapshot': () => state,
      'weixin.config.update': (input) => {
        configCalls.push(input)
        state = {
          ...state,
          config: {
            ...state.config,
            ...input,
            sessionPolicy: { ...state.config.sessionPolicy, ...input.sessionPolicy }
          }
        }
        return state
      }
    }
  })

  view = await mount(panelModule, { host })
  assert.ok(view.find({ text: /会话策略仅适用于直达模式/ }))
  assert.equal(view.find({ label: '空闲多久后换新' }), null)
  assert.equal(view.find({ label: '每个会话消息上限' }), null)
  assert.equal(view.find({ label: '每日换新时间（本地）' }), null)
  assert.equal(view.find({ label: '手动切换会话' }), null)

  await view.select({ label: '消息路由模式' }, 'direct')
  assert.ok(view.find({ text: '直达会话策略' }))
  assert.equal(view.find({ label: '空闲多久后换新' })?.props.value, '60')
  assert.equal(view.find({ label: '每个会话消息上限' })?.props.value, '30')
  assert.equal(view.find({ label: '每日换新时间（本地）' })?.props.value, '4')
  assert.equal(view.find({ label: '手动切换会话' })?.props.value, 'true')
  assert.ok(view.find({ text: /不会中断旧任务/ }))
  assert.ok(view.find({ text: /只计算微信发给 Bot 的消息；达到上限后，下一条消息才换新会话/ }))
  assert.ok(view.find({ text: '/new [内容]' }))
  assert.ok(view.find({ text: '/continue [内容]' }))
  assert.ok(view.find({ text: '/status' }))

  await view.select({ label: '空闲多久后换新' }, '120')
  await view.select({ label: '每个会话消息上限' }, '50')
  await view.select({ label: '每日换新时间（本地）' }, '23')
  await view.select({ label: '手动切换会话' }, 'false')
  assert.deepEqual(state.config.sessionPolicy, {
    idleMinutes: 120,
    maxMessages: 50,
    dailyResetHour: 23,
    allowManualReset: false
  })
  assert.deepEqual(configCalls, [
    { routingMode: 'direct' },
    { sessionPolicy: { idleMinutes: 120 } },
    { sessionPolicy: { maxMessages: 50 } },
    { sessionPolicy: { dailyResetHour: 23 } },
    { sessionPolicy: { allowManualReset: false } }
  ])

  // Each automatic rule can be disabled; midnight remains distinct from disabled.
  await view.select({ label: '空闲多久后换新' }, '0')
  await view.select({ label: '每个会话消息上限' }, '0')
  await view.select({ label: '每日换新时间（本地）' }, '-1')
  assert.deepEqual(state.config.sessionPolicy, {
    idleMinutes: 0,
    maxMessages: 0,
    dailyResetHour: -1,
    allowManualReset: false
  })
  await view.select({ label: '每日换新时间（本地）' }, '0')
  await view.select({ label: '手动切换会话' }, 'true')
  assert.equal(state.config.sessionPolicy.dailyResetHour, 0)
  assert.equal(state.config.sessionPolicy.allowManualReset, true)
  assert.deepEqual(configCalls.slice(5), [
    { sessionPolicy: { idleMinutes: 0 } },
    { sessionPolicy: { maxMessages: 0 } },
    { sessionPolicy: { dailyResetHour: -1 } },
    { sessionPolicy: { dailyResetHour: 0 } },
    { sessionPolicy: { allowManualReset: true } }
  ])

  await view.select({ label: '消息路由模式' }, 'unified')
  assert.ok(view.find({ text: /会话策略仅适用于直达模式/ }))
  assert.equal(view.find({ text: '直达会话策略' }), null)
  assert.equal(view.find({ label: '每个会话消息上限' }), null)
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})

test('panel reflects pushed session policy, including values outside the presets', async () => {
  const state = baseSnapshot()
  state.config.routingMode = 'direct'
  const host = mockHost({ requests: { 'weixin.snapshot': () => state } })
  view = await mount(panelModule, { host })

  const sessionPolicy = {
    idleMinutes: 45,
    maxMessages: 75,
    dailyResetHour: -1,
    allowManualReset: false
  }
  await view.post('weixin.state', {
    ...state,
    config: { ...state.config, sessionPolicy }
  })

  const idle = view.find({ label: '空闲多久后换新' })
  const messages = view.find({ label: '每个会话消息上限' })
  assert.equal(idle?.props.value, '45')
  assert.equal(messages?.props.value, '75')
  assert.ok((idle?.props.options as { value: string }[]).some((option) => option.value === '45'))
  assert.ok((messages?.props.options as { value: string }[]).some((option) => option.value === '75'))
  assert.equal(view.find({ label: '每日换新时间（本地）' })?.props.value, '-1')
  assert.equal(view.find({ label: '手动切换会话' })?.props.value, 'false')
  assert.deepEqual(view.errors, [])
  assert.deepEqual(view.refusals, [])
})
