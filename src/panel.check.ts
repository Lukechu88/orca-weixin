import { defineCheck } from 'orca/testing'
import { DEFAULT_SESSION_POLICY, type WeixinSnapshot } from './protocol'

const DEMO_BOTS = [
  { id: 'bot-1', name: 'WeChat-Bot', agent: 'claude' },
  { id: 'bot-2', name: 'Codex', agent: 'codex' },
  { id: 'bot-3', name: 'Grok', agent: 'grok' },
  { id: 'bot-4', name: 'Antigravity', agent: 'gemini' }
]

const EMPTY_QR: WeixinSnapshot['qr'] = {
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
}

const UNBOUND_SNAPSHOT: WeixinSnapshot = {
  connectionState: 'unbound',
  bound: false,
  running: false,
  botId: null,
  maskedOwnerUserId: null,
  baseUrl: 'https://ilinkai.weixin.qq.com',
  savedAt: null,
  lastError: null,
  stateDir: '~/.orca-weixin',
  qr: EMPTY_QR,
  config: {
    sessionPolicy: DEFAULT_SESSION_POLICY,
    routingMode: 'unified',
    entryBot: 'WeChat-Bot',
    defaultBot: 'WeChat-Bot',
    autoStart: false
  },
  bots: DEMO_BOTS,
  activity: []
}

const QR_LOGIN_SNAPSHOT: WeixinSnapshot = {
  ...UNBOUND_SNAPSHOT,
  connectionState: 'qr_waiting',
  qr: {
    active: true,
    status: 'wait',
    message: '请使用手机微信扫描上方二维码',
    qrcodeUrl: 'https://github.com/Lukechu88/orca-weixin',
    imagePath: 'assets/qr-demo.png',
    unicodeQr: '██▀▀██\n▀▀██▀▀',
    svgQr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"></svg>',
    startedAt: 1_764_555_000_000,
    needsVerifyCode: false,
    verifyError: null
  }
}

const VERIFY_CODE_SNAPSHOT: WeixinSnapshot = {
  ...QR_LOGIN_SNAPSHOT,
  connectionState: 'qr_verify_code',
  qr: {
    ...QR_LOGIN_SNAPSHOT.qr,
    status: 'need_verifycode',
    message: '请在下方输入手机微信上显示的配对数字',
    needsVerifyCode: true,
    verifyError: null
  }
}

const CONNECTED_SNAPSHOT: WeixinSnapshot = {
  connectionState: 'connected',
  bound: true,
  running: true,
  botId: 'ilink_bot_9f82a1c4',
  maskedOwnerUserId: 'wxid***88a@im.wechat',
  baseUrl: 'https://ilinkai.weixin.qq.com',
  savedAt: '2026-12-01T02:00:00.000Z',
  lastError: null,
  stateDir: '~/.orca-weixin',
  qr: EMPTY_QR,
  config: {
    sessionPolicy: DEFAULT_SESSION_POLICY,
    routingMode: 'direct',
    entryBot: 'WeChat-Bot',
    defaultBot: 'WeChat-Bot',
    autoStart: false
  },
  bots: DEMO_BOTS,
  activity: [
    {
      id: 'act-1',
      timestamp: 1_764_555_120_000,
      direction: 'outbound',
      botName: 'Codex',
      snippet: '【Codex】已完成 PR 代码审查，发现 2 处边界条件可优化。',
      status: 'ok'
    },
    {
      id: 'act-2',
      timestamp: 1_764_555_090_000,
      direction: 'inbound',
      botName: 'Codex',
      snippet: '@codex 帮我看一下今天这个分支的单元测试覆盖率',
      status: 'ok'
    },
    {
      id: 'act-3',
      timestamp: 1_764_554_900_000,
      direction: 'system',
      botName: 'Listener',
      snippet: '已启动微信消息监听 (统一入口模式)',
      status: 'ok'
    }
  ]
}

export default defineCheck({
  unbound: {
    requests: {
      'weixin.snapshot': () => UNBOUND_SNAPSHOT
    }
  },
  qrLogin: {
    requests: {
      'weixin.snapshot': () => QR_LOGIN_SNAPSHOT
    }
  },
  verifyCode: {
    requests: {
      'weixin.snapshot': () => VERIFY_CODE_SNAPSHOT
    }
  },
  connected: {
    requests: {
      'weixin.snapshot': () => CONNECTED_SNAPSHOT
    }
  }
})
