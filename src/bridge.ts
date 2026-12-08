import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  DEFAULT_BASE_URL,
  DEFAULT_CDN_BASE_URL,
  MessageType,
  STALE_TOKEN_ERRCODE,
  TypingStatus,
  downloadInboundMedia,
  extractMessageContent,
  fetchQRCode,
  getConfig,
  getUpdates,
  notifyStart,
  notifyStop,
  pollQRStatus,
  sendText,
  sendTyping,
  type FetchLike
} from './ilink'
import type {
  ConfigUpdateInput,
  ConnectionState,
  OrcaBotInfo,
  QrViewState,
  WeixinSnapshot
} from './protocol'
import { encodeQrMatrix, renderQrPng, renderQrSvg, renderQrUnicode } from './qrcode'
import {
  formatAgentsListReply,
  maskUserId,
  parseAgentRouting,
  resolveBotName,
  resolveDefaultBotName,
  resolveEntryBotName
} from './routing'
import { StateStore, type AccountRecord } from './state'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = path.resolve(__dirname, '..')
const DEFAULT_ASSETS_DIR = path.join(PLUGIN_ROOT, 'assets')
const DEFAULT_CLI_PATH = path.join(PLUGIN_ROOT, 'bin', 'orca-weixin.mjs')

const DIRECT_SUBCHAT_TITLE = '微信 ClawBot'

function resolveOrcaBin(): string {
  if (process.env.ORCA_CLI_COMMAND?.trim()) {
    return process.env.ORCA_CLI_COMMAND.trim()
  }
  const candidates = [
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    path.join(process.env.HOME || '', '.local', 'bin', 'orca'),
    '/opt/homebrew/bin/orca',
    '/usr/local/bin/orca'
  ]
  for (const p of candidates) {
    if (p && fs.existsSync(p)) return p
  }
  return 'orca'
}

export type RunOrcaFn = (args: string[], opts?: { timeoutMs?: number }) => string

export interface WeixinBridgeOptions {
  stateDir?: string
  assetsDir?: string
  cliPath?: string
  fetchFn?: FetchLike
  runOrca?: RunOrcaFn
  onStateChange?: (snapshot: WeixinSnapshot) => void
  onNotify?: (title: string, body: string) => void
  onLog?: (message: string) => void
}

function defaultRunOrca(args: string[], opts: { timeoutMs?: number } = {}): string {
  const extraPaths = [
    '/Applications/Orca.app/Contents/Resources/bin',
    path.join(process.env.HOME || '', '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin'
  ]
  const env = {
    ...process.env,
    PATH: `${extraPaths.join(':')}:${process.env.PATH || ''}`
  }
  try {
    return execFileSync(resolveOrcaBin(), args, {
      encoding: 'utf-8', env, timeout: opts.timeoutMs ?? 15_000,
      stdio: ['ignore', 'pipe', 'pipe']
    })
  } catch (error) {
    const failure = error as { stdout?: string; status?: number }
    if (args[0] === 'agent' && args[1] === 'wait' && failure.status === 2 && failure.stdout) return failure.stdout
    throw new Error(`Orca ${args[0]} ${args[1]} failed (exit ${failure.status ?? 'unknown'})`)
  }
}

function emptyQrState(): QrViewState {
  return {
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
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export class WeixinBridgeService {
  readonly store: StateStore
  private readonly assetsDir: string
  private readonly cliPath: string
  private readonly fetchFn: FetchLike
  private readonly runOrca: RunOrcaFn
  private readonly onStateChange?: (snapshot: WeixinSnapshot) => void
  private readonly onNotify?: (title: string, body: string) => void
  private readonly onLog?: (message: string) => void

  private bots: OrcaBotInfo[] = []
  private qr: QrViewState = emptyQrState()
  private qrAbort: AbortController | null = null
  private qrSeq = 0
  private pendingVerifyResolver: ((code: string) => void) | null = null
  private queuedVerifyCode: string | null = null

  private running = false
  private tokenExpired = false
  private lastError: string | null = null
  private daemonAbort: AbortController | null = null
  private typingTimers = new Map<string, ReturnType<typeof setInterval>>()

  constructor(opts: WeixinBridgeOptions = {}) {
    this.store = new StateStore(opts.stateDir)
    this.assetsDir = opts.assetsDir ?? DEFAULT_ASSETS_DIR
    this.cliPath = opts.cliPath ?? DEFAULT_CLI_PATH
    this.fetchFn = opts.fetchFn ?? fetch
    this.runOrca = opts.runOrca ?? defaultRunOrca
    this.onStateChange = opts.onStateChange
    this.onNotify = opts.onNotify
    this.onLog = opts.onLog
  }

  private log(msg: string): void {
    this.onLog?.(`[weixin] ${msg}`)
  }

  private emit(): WeixinSnapshot {
    const snap = this.getSnapshot()
    this.onStateChange?.(snap)
    return snap
  }

  private computeConnectionState(account: AccountRecord | null): ConnectionState {
    if (this.qr.active) {
      if (this.qr.needsVerifyCode || this.qr.status === 'need_verifycode') return 'qr_verify_code'
      if (this.qr.status === 'scaned' || this.qr.status === 'scaned_but_redirect') {
        return 'qr_scanned'
      }
      return 'qr_waiting'
    }
    if (this.tokenExpired) return 'token_expired'
    if (this.running && account?.botToken) return 'connected'
    if (account?.botToken) return 'stopped'
    if (this.lastError) return 'error'
    return 'unbound'
  }

  refreshBots(): OrcaBotInfo[] {
    try {
      const raw = this.runOrca(['bot', 'list', '--json'], { timeoutMs: 8_000 })
      const parsed = JSON.parse(raw) as { result?: { bots?: OrcaBotInfo[] }; bots?: OrcaBotInfo[] }
      const list = parsed?.result?.bots ?? parsed?.bots ?? []
      if (Array.isArray(list)) {
        this.bots = list
          .filter((b) => b && typeof b.name === 'string')
          .map((b) => ({
            id: String(b.id ?? b.name),
            name: String(b.name),
            agent: String(b.agent ?? 'bot')
          }))
      }
    } catch (err) {
      this.log(`refreshBots skipped: ${String(err)}`)
    }
    return this.bots
  }

  getSnapshot(): WeixinSnapshot {
    const account = this.store.getAccount()
    const cfg = this.store.getConfig()
    const entryBot = resolveEntryBotName(this.bots, cfg.entryBot)
    const defaultBot = resolveDefaultBotName(this.bots, cfg.defaultBot, cfg.entryBot)
    return {
      connectionState: this.computeConnectionState(account),
      bound: Boolean(account?.botToken),
      running: this.running,
      botId: account?.accountId ?? null,
      maskedOwnerUserId: maskUserId(account?.ownerUserId),
      baseUrl: account?.baseUrl || DEFAULT_BASE_URL,
      savedAt: account?.savedAt ?? null,
      lastError: this.lastError,
      stateDir: this.store.dir,
      qr: { ...this.qr },
      config: {
        routingMode: cfg.routingMode,
        entryBot,
        defaultBot,
        autoStart: cfg.autoStart
      },
      bots: [...this.bots],
      activity: this.store.getActivity(20)
    }
  }

  updateConfig(patch: ConfigUpdateInput): WeixinSnapshot {
    this.store.saveConfig(patch)
    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'system',
      botName: patch.defaultBot || patch.entryBot || 'Config',
      snippet: `路由配置已更新 (${patch.routingMode ?? this.store.getConfig().routingMode})`,
      status: 'ok'
    })
    return this.emit()
  }

  clearActivity(): WeixinSnapshot {
    this.store.clearActivity()
    return this.emit()
  }

  // -------------------------------------------------------------------------
  // QR Login Flow
  // -------------------------------------------------------------------------

  private cleanupLiveQrAssets(): void {
    try {
      if (!fs.existsSync(this.assetsDir)) return
      for (const name of fs.readdirSync(this.assetsDir)) {
        if (name.startsWith('qr-live-') && name.endsWith('.png')) {
          try {
            fs.unlinkSync(path.join(this.assetsDir, name))
          } catch {}
        }
      }
    } catch {}
  }

  private renderAndSaveQr(qrcodeUrl: string): {
    imagePath: string
    unicodeQr: string
    svgQr: string
  } {
    const matrix = encodeQrMatrix(qrcodeUrl)
    const pngBuf = renderQrPng(matrix, { moduleSize: 8, margin: 4 })
    const svgQr = renderQrSvg(matrix, { moduleSize: 6, margin: 4 })
    const unicodeQr = renderQrUnicode(matrix, { margin: 2 })

    this.store.ensureDirs()
    try {
      fs.writeFileSync(this.store.filePath('qrcode.png'), pngBuf, { mode: 0o600 })
    } catch {}

    let imagePath = ''
    try {
      fs.mkdirSync(this.assetsDir, { recursive: true })
      this.cleanupLiveQrAssets()
      this.qrSeq += 1
      const fileName = `qr-live-${Date.now()}-${this.qrSeq}.png`
      fs.writeFileSync(path.join(this.assetsDir, fileName), pngBuf)
      imagePath = `assets/${fileName}`
    } catch (err) {
      this.log(`Could not write live QR image to assets/: ${String(err)}`)
    }

    return { imagePath, unicodeQr, svgQr }
  }

  async generateQr(): Promise<WeixinSnapshot> {
    this.cancelQrInternal()
    this.lastError = null
    this.tokenExpired = false

    const existing = this.store.getAccount()
    const localTokens = existing?.botToken ? [existing.botToken] : []

    let qrResp
    try {
      qrResp = await fetchQRCode({ localTokens, fetchFn: this.fetchFn })
    } catch (err) {
      this.lastError = `获取二维码失败: ${String(err)}`
      return this.emit()
    }

    if (!qrResp?.qrcode || !qrResp?.qrcode_img_content) {
      this.lastError = `微信返回了无效的二维码响应`
      return this.emit()
    }

    const rendered = this.renderAndSaveQr(qrResp.qrcode_img_content)
    const abort = new AbortController()
    this.qrAbort = abort
    this.qr = {
      active: true,
      status: 'wait',
      message: '请使用手机微信扫描上方二维码',
      qrcodeUrl: qrResp.qrcode_img_content,
      imagePath: rendered.imagePath,
      unicodeQr: rendered.unicodeQr,
      svgQr: rendered.svgQr,
      startedAt: Date.now(),
      needsVerifyCode: false,
      verifyError: null
    }
    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'system',
      botName: 'iLink',
      snippet: '已生成微信 ClawBot 扫码二维码，等待扫描',
      status: 'pending'
    })

    const snap = this.emit()
    void this.pollQrLoop(qrResp.qrcode, abort.signal)
    return snap
  }

  submitVerifyCode(code: string): WeixinSnapshot {
    const clean = String(code ?? '').trim()
    if (!clean) {
      this.qr.verifyError = '请输入手机微信显示的配对验证码'
      return this.emit()
    }
    this.qr.verifyError = null
    this.qr.message = '正在提交配对验证码...'
    if (this.pendingVerifyResolver) {
      const resolve = this.pendingVerifyResolver
      this.pendingVerifyResolver = null
      resolve(clean)
    } else {
      this.queuedVerifyCode = clean
    }
    return this.emit()
  }

  private cancelQrInternal(): void {
    if (this.qrAbort) {
      this.qrAbort.abort()
      this.qrAbort = null
    }
    this.pendingVerifyResolver = null
    this.queuedVerifyCode = null
    this.qr = emptyQrState()
    this.cleanupLiveQrAssets()
  }

  cancelQr(): WeixinSnapshot {
    this.cancelQrInternal()
    return this.emit()
  }

  private waitForVerifyCode(signal: AbortSignal): Promise<string | null> {
    if (this.queuedVerifyCode) {
      const c = this.queuedVerifyCode
      this.queuedVerifyCode = null
      return Promise.resolve(c)
    }
    return new Promise((resolve) => {
      const onAbort = () => {
        this.pendingVerifyResolver = null
        resolve(null)
      }
      if (signal.aborted) {
        resolve(null)
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      this.pendingVerifyResolver = (code: string) => {
        signal.removeEventListener('abort', onAbort)
        resolve(code)
      }
    })
  }

  private async pollQrLoop(initialQrCode: string, signal: AbortSignal): Promise<void> {
    let activeQr = initialQrCode
    let currentBaseUrl = DEFAULT_BASE_URL
    let pendingVerifyCode: string | undefined = undefined
    let refreshCount = 0
    const deadline = Date.now() + 8 * 60_000

    while (!signal.aborted && Date.now() < deadline) {
      if (!pendingVerifyCode && this.queuedVerifyCode) {
        pendingVerifyCode = this.queuedVerifyCode
        this.queuedVerifyCode = null
      }

      const resp = await pollQRStatus({
        baseUrl: currentBaseUrl,
        qrcode: activeQr,
        verifyCode: pendingVerifyCode,
        abortSignal: signal,
        fetchFn: this.fetchFn
      })
      if (signal.aborted) return

      if (resp.status === 'wait') {
        await sleep(1000, signal)
        continue
      }

      if (resp.status === 'scaned') {
        pendingVerifyCode = undefined
        this.qr.status = 'scaned'
        this.qr.needsVerifyCode = false
        this.qr.verifyError = null
        this.qr.message = '已扫码，请在手机微信上点击确认连接'
        this.emit()
        await sleep(1000, signal)
        continue
      }

      if (resp.status === 'scaned_but_redirect' && resp.redirect_host) {
        currentBaseUrl = `https://${resp.redirect_host}`
        this.qr.status = 'scaned_but_redirect'
        this.qr.message = `已扫码，正在切换至最优登录节点...`
        this.emit()
        continue
      }

      if (resp.status === 'need_verifycode') {
        const wasRetry = Boolean(pendingVerifyCode)
        this.qr.status = 'need_verifycode'
        this.qr.needsVerifyCode = true
        this.qr.verifyError = wasRetry ? '配对验证码不匹配，请重新输入' : null
        this.qr.message = '请在下方输入手机微信上显示的配对数字'
        this.emit()

        const code = await this.waitForVerifyCode(signal)
        if (!code || signal.aborted) return
        pendingVerifyCode = code
        continue
      }

      if (resp.status === 'expired' || resp.status === 'verify_code_blocked') {
        refreshCount += 1
        if (refreshCount > 3) {
          this.qr.active = false
          this.qr.status = 'expired'
          this.qr.message = '二维码已过期，请点击“生成微信扫码二维码”重试'
          this.cleanupLiveQrAssets()
          this.emit()
          return
        }
        try {
          const existing = this.store.getAccount()
          const nextQr = await fetchQRCode({
            localTokens: existing?.botToken ? [existing.botToken] : [],
            fetchFn: this.fetchFn
          })
          activeQr = nextQr.qrcode
          currentBaseUrl = DEFAULT_BASE_URL
          pendingVerifyCode = undefined
          const rendered = this.renderAndSaveQr(nextQr.qrcode_img_content)
          this.qr = {
            ...this.qr,
            status: 'wait',
            message: `二维码已自动刷新 (${refreshCount}/3)，请扫描新二维码`,
            qrcodeUrl: nextQr.qrcode_img_content,
            imagePath: rendered.imagePath,
            unicodeQr: rendered.unicodeQr,
            svgQr: rendered.svgQr,
            startedAt: Date.now(),
            needsVerifyCode: false,
            verifyError: null
          }
          this.emit()
        } catch (err) {
          this.qr.active = false
          this.qr.status = 'error'
          this.lastError = `自动刷新二维码失败: ${String(err)}`
          this.emit()
          return
        }
        continue
      }

      if (resp.status === 'binded_redirect') {
        const existing = this.store.getAccount()
        this.cancelQrInternal()
        if (existing?.botToken) {
          this.store.appendActivity({
            timestamp: Date.now(),
            direction: 'system',
            botName: 'iLink',
            snippet: '复用已绑定的微信 ClawBot 凭据，启动监听',
            status: 'ok'
          })
          await this.start()
          return
        }
        this.lastError = '微信提示已绑定，但本地缺少 account.json 凭据，请重新扫码'
        this.emit()
        return
      }

      if (resp.status === 'confirmed' && resp.bot_token) {
        const saved: AccountRecord = {
          accountId: resp.ilink_bot_id || 'clawbot',
          botToken: resp.bot_token,
          baseUrl: resp.baseurl || DEFAULT_BASE_URL,
          cdnBaseUrl: DEFAULT_CDN_BASE_URL,
          ownerUserId: resp.ilink_user_id || '',
          savedAt: new Date().toISOString()
        }
        this.store.saveAccount(saved)
        this.cancelQrInternal()
        this.tokenExpired = false
        this.lastError = null
        this.store.appendActivity({
          timestamp: Date.now(),
          direction: 'system',
          botName: 'iLink',
          snippet: `微信扫码绑定成功 (botId=${saved.accountId})`,
          status: 'ok'
        })
        this.onNotify?.('WeChat ClawBot 已连接', `绑定成功，Bot ID: ${saved.accountId}`)
        await this.start()
        return
      }

      await sleep(1000, signal)
    }

    if (!signal.aborted) {
      this.cancelQrInternal()
      this.lastError = '等待扫码超时，请重新生成二维码'
      this.emit()
    }
  }

  // -------------------------------------------------------------------------
  // Listener Daemon Lifecycle
  // -------------------------------------------------------------------------

  async start(): Promise<WeixinSnapshot> {
    const account = this.store.getAccount()
    if (!account?.botToken) {
      this.lastError = '尚未绑定微信 ClawBot，请先生成二维码扫码登录'
      return this.emit()
    }
    if (this.running) return this.getSnapshot()

    this.lastError = null
    this.tokenExpired = false
    this.refreshBots()

    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    await notifyStart({ baseUrl, token: account.botToken, fetchFn: this.fetchFn }).catch((err) => {
      this.log(`notifyStart warning: ${String(err)}`)
    })

    const abort = new AbortController()
    this.daemonAbort = abort
    this.running = true

    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'system',
      botName: 'Listener',
      snippet: `已启动微信消息监听 (${this.store.getConfig().routingMode === 'unified' ? '统一入口模式' : '直达子会话模式'})`,
      status: 'ok'
    })

    const snap = this.emit()
    void this.runUpdatesLoop(account, abort.signal)
    return snap
  }

  async stop(): Promise<WeixinSnapshot> {
    const wasRunning = this.running
    const account = this.store.getAccount()
    this.running = false
    if (this.daemonAbort) {
      this.daemonAbort.abort()
      this.daemonAbort = null
    }
    for (const timer of this.typingTimers.values()) {
      clearInterval(timer)
    }
    this.typingTimers.clear()

    if (wasRunning && account?.botToken) {
      await notifyStop({
        baseUrl: account.baseUrl || DEFAULT_BASE_URL,
        token: account.botToken,
        fetchFn: this.fetchFn
      }).catch(() => {})
      this.store.appendActivity({
        timestamp: Date.now(),
        direction: 'system',
        botName: 'Listener',
        snippet: '已停止微信消息监听',
        status: 'ok'
      })
    }
    return this.emit()
  }

  async restart(): Promise<WeixinSnapshot> {
    await this.stop()
    return this.start()
  }

  async logout(): Promise<WeixinSnapshot> {
    this.cancelQrInternal()
    await this.stop()
    this.store.clearAccount()
    this.tokenExpired = false
    this.lastError = null
    this.store.appendActivity({
      timestamp: Date.now(),
      direction: 'system',
      botName: 'Account',
      snippet: '已退出微信绑定并清除本地凭据',
      status: 'ok'
    })
    return this.emit()
  }

  async dispose(): Promise<void> {
    this.cancelQrInternal()
    await this.stop()
  }

  // -------------------------------------------------------------------------
  // Typing Indicator
  // -------------------------------------------------------------------------

  private startTypingKeeper(baseUrl: string, token: string, userId: string, typingTicket: string): void {
    this.clearTypingTimer(userId)
    const startedAt = Date.now()
    void sendTyping({
      baseUrl,
      token,
      ilinkUserId: userId,
      typingTicket,
      status: TypingStatus.TYPING,
      fetchFn: this.fetchFn
    }).catch(() => {})

    const timer = setInterval(() => {
      if (!this.running || Date.now() - startedAt > 90_000) {
        this.clearTypingTimer(userId)
        return
      }
      void sendTyping({
        baseUrl,
        token,
        ilinkUserId: userId,
        typingTicket,
        status: TypingStatus.TYPING,
        fetchFn: this.fetchFn
      }).catch(() => {})
    }, 8_000)
    timer.unref?.()
    this.typingTimers.set(userId, timer)
  }

  private clearTypingTimer(userId: string): void {
    const existing = this.typingTimers.get(userId)
    if (existing) {
      clearInterval(existing)
      this.typingTimers.delete(userId)
    }
  }

  private async stopTypingNow(baseUrl: string, token: string, userId: string): Promise<void> {
    this.clearTypingTimer(userId)
    const tickets = this.store.getTypingTickets()
    if (tickets[userId]) {
      await sendTyping({
        baseUrl,
        token,
        ilinkUserId: userId,
        typingTicket: tickets[userId],
        status: TypingStatus.CANCEL,
        fetchFn: this.fetchFn
      }).catch(() => {})
    }
  }

  // -------------------------------------------------------------------------
  // Dispatch to Orca
  // -------------------------------------------------------------------------

  private async askChat(bot: string, direct: boolean, message: string, signal: AbortSignal): Promise<string> {
    const chats = JSON.parse(this.runOrca(['bot', 'chats', '--bot', bot, '--json'])).result.chats as
      { id: string; title: string; home: boolean; closed: boolean }[]
    const matches = chats.filter(chat => !chat.closed && (direct ? chat.title === DIRECT_SUBCHAT_TITLE : chat.home))
    if (matches.length !== 1 || !matches[0].id) throw new Error('未找到唯一的目标聊天')
    const session = matches[0].id
    const address = `orca_session_id:${session}`
    const requestMarker = randomUUID()
    const prompt = `${message}\n\n微信桥接回信格式：第一行原样输出下面的请求编号，第二行起写给发起人的完整答复。桥接器只转发第二行起的内容。\n${requestMarker}`
    const send = JSON.parse(this.runOrca(['agent', 'send', address, prompt, '--json'])).result
    if (send.status !== 'accepted' || send.receipt?.orcaSessionId !== session || !send.receipt.requestId) {
      throw new Error('无法确认 Orca 已接受投递')
    }
    const requestId = send.receipt.requestId
    const deadline = Date.now() + 15 * 60_000
    while (!signal.aborted && Date.now() < deadline) {
      const wait = JSON.parse(this.runOrca(['agent', 'wait', requestId, '--timeout', '1', '--json'])).result
      if (wait?.requestId !== requestId || wait.orcaSessionId !== session) throw new Error('Orca 回执不匹配')
      if (wait.status === 'timed_out') {
        await sleep(1500, signal)
        continue
      }
      if (wait.status !== 'done' || wait.turn !== 'own' || wait.outcome !== 'success') {
        throw new Error('Orca 未确认本条消息有独立且成功的答复')
      }
      const read = JSON.parse(this.runOrca(['agent', 'read', address, '--limit', '100', '--json'])).result
      if (read.orcaSessionId !== session) throw new Error('Orca 回信会话不匹配')
      const entries = read.entries as {kind: string; role?: string; text?: string; shortened?: boolean}[]
      const prompts = entries.filter(entry => entry.kind === 'message' && entry.role === 'user' &&
        !entry.shortened && entry.text === prompt)
      if (prompts.length !== 1) throw new Error('未找到唯一的请求记录')
      const start = entries.indexOf(prompts[0])
      const following = entries.slice(start + 1)
      const nextUser = following.findIndex(entry => entry.kind === 'message' && entry.role === 'user')
      const turn = nextUser === -1 ? following : following.slice(0, nextUser)
      const answers: string[] = []
      for (const entry of turn) {
        if (entry.kind !== 'message' || entry.role !== 'assistant' || !entry.text) continue
        const [header, ...body] = entry.text.split(/\r?\n/)
        if (header.trim() === requestMarker || header.trim() === `[微信回信 ${requestMarker}]`) {
          if (entry.shortened) throw new Error('未找到完整的答复')
          answers.push(body.join('\n').trim())
        }
      }
      const answer = answers.length === 1 ? answers[0] : ''
      if (!answer) throw new Error('未找到本条消息对应的完整答复')
      return answer
    }
    throw new Error('等待 Orca 回复已停止或超时')
  }

  // -------------------------------------------------------------------------
  // iLink Long-Poll Loop
  // -------------------------------------------------------------------------

  private async runUpdatesLoop(account: AccountRecord, signal: AbortSignal): Promise<void> {
    const baseUrl = account.baseUrl || DEFAULT_BASE_URL
    const cdnBaseUrl = account.cdnBaseUrl || DEFAULT_CDN_BASE_URL
    const token = account.botToken
    let getUpdatesBuf = this.store.getSyncBuf()
    let nextTimeoutMs = 35_000
    let consecutiveFailures = 0
    const seenMsgIds = new Set<string>()

    while (!signal.aborted && this.running) {
      try {
        const pollStartedAt = Date.now()
        const resp = await getUpdates({
          baseUrl,
          token,
          getUpdatesBuf,
          timeoutMs: nextTimeoutMs,
          abortSignal: signal,
          fetchFn: this.fetchFn
        })
        if (signal.aborted) break

        if (resp.longpolling_timeout_ms && resp.longpolling_timeout_ms > 0) {
          nextTimeoutMs = resp.longpolling_timeout_ms
        }

        const isErr =
          (resp.ret !== undefined && resp.ret !== 0) ||
          (resp.errcode !== undefined && resp.errcode !== 0)
        if (isErr) {
          if (resp.errcode === STALE_TOKEN_ERRCODE || resp.ret === STALE_TOKEN_ERRCODE) {
            this.running = false
            this.tokenExpired = true
            this.lastError = '微信登录会话已过期 (-14)，请重新扫码绑定'
            this.store.appendActivity({
              timestamp: Date.now(),
              direction: 'system',
              botName: 'iLink',
              snippet: '会话已过期 (-14)，监听已停止，请重新扫码',
              status: 'error'
            })
            this.onNotify?.('WeChat ClawBot 登录已过期', '微信返回 -14，请在面板中重新扫码连接。')
            this.emit()
            return
          }
          consecutiveFailures += 1
          this.log(
            `getUpdates error (${consecutiveFailures}): ret=${resp.ret} errcode=${resp.errcode} errmsg=${resp.errmsg || ''}`
          )
          await sleep(consecutiveFailures >= 3 ? 30_000 : 2_000, signal)
          if (consecutiveFailures >= 3) consecutiveFailures = 0
          continue
        }

        consecutiveFailures = 0
        if (resp.get_updates_buf != null && resp.get_updates_buf !== '') {
          getUpdatesBuf = resp.get_updates_buf
        }

        for (const msg of resp.msgs ?? []) {
          if (signal.aborted) break
          if (msg.message_type === MessageType.BOT) continue
          const msgId =
            msg.message_id ||
            msg.item_list?.find((i) => i.msg_id)?.msg_id ||
            (msg.seq != null && msg.create_time_ms != null ? `${msg.seq}-${msg.create_time_ms}` : undefined)
          if (msgId && seenMsgIds.has(msgId)) continue
          if (msgId) {
            seenMsgIds.add(msgId)
            if (seenMsgIds.size > 500) {
              const first = seenMsgIds.values().next().value
              if (first) seenMsgIds.delete(first)
            }
          }

          const fromUserId = (msg.from_user_id || '').trim()
          if (!fromUserId) continue

          // Strict security: lock allowFrom exclusively to the bound ownerUserId
          if (!account.ownerUserId || fromUserId !== account.ownerUserId || !msg.context_token) continue

          if (msg.context_token) {
            this.store.setContextToken(fromUserId, msg.context_token)
          }

          const { text, quoteSummary, mediaItems } = extractMessageContent(msg)
          const downloaded = []
          for (const mItem of mediaItems) {
            try {
              const dl = await downloadInboundMedia(
                mItem,
                this.store.inboundDir,
                cdnBaseUrl,
                this.fetchFn
              )
              if (dl) downloaded.push(dl)
            } catch (err) {
              this.log(`Media download failed: ${String(err)}`)
            }
          }

          if (!text && downloaded.length === 0) continue

          this.refreshBots()
          const cfg = this.store.getConfig()
          const entryBot = resolveEntryBotName(this.bots, cfg.entryBot)
          const defaultBot = resolveDefaultBotName(this.bots, cfg.defaultBot, cfg.entryBot)
          const routeInfo = parseAgentRouting(text, this.bots, defaultBot)

          if (routeInfo.kind === 'list_agents') {
            const reply = formatAgentsListReply({
              routingMode: cfg.routingMode,
              entryBot,
              defaultBot,
              bots: this.bots
            })
            await sendText({
              baseUrl,
              token,
              to: fromUserId,
              text: reply,
              contextToken: msg.context_token,
              fetchFn: this.fetchFn
            })
            this.store.appendActivity({
              timestamp: Date.now(),
              direction: 'outbound',
              botName: 'Command',
              snippet: '/agents -> 已返回可用 Bot 列表',
              status: 'ok'
            })
            this.emit()
            continue
          }

          if (routeInfo.kind === 'switch_agent') {
            const resolved = resolveBotName(routeInfo.rawTarget, this.bots)
            if (!resolved) {
              const available = this.bots.map((b) => b.name).join('、') || entryBot
              await sendText({
                baseUrl,
                token,
                to: fromUserId,
                text: `⚠️ 未找到名为 "${routeInfo.rawTarget}" 的 Bot。\n当前可用：${available}`,
                contextToken: msg.context_token,
                fetchFn: this.fetchFn
              })
              continue
            }
            this.store.saveConfig({ defaultBot: resolved })
            await sendText({
              baseUrl,
              token,
              to: fromUserId,
              text:
                cfg.routingMode === 'unified'
                  ? `✅ 已将默认回答切换为：${resolved}\n所有消息仍统一汇总在 Orca 的 ${entryBot} 主窗口展示。`
                  : `✅ 已将默认回答切换为：${resolved}（直达子会话模式）。`,
              contextToken: msg.context_token,
              fetchFn: this.fetchFn
            })
            this.store.appendActivity({
              timestamp: Date.now(),
              direction: 'system',
              botName: resolved,
              snippet: `通过微信 /use 切换默认回答 Bot -> ${resolved}`,
              status: 'ok'
            })
            this.emit()
            continue
          }

          const targetBot = routeInfo.botName || entryBot
          const effectiveText = routeInfo.cleanText
          if (!effectiveText && downloaded.length === 0) {
            await sendText({
              baseUrl,
              token,
              to: fromUserId,
              text: `请在 @${targetBot} 后面附上要发送的内容，或发 \`/use ${targetBot}\` 切换默认 Bot。`,
              contextToken: msg.context_token,
              fetchFn: this.fetchFn
            })
            continue
          }

          const deliveryKey = msgId ? `wx:${account.accountId}:${msgId}` : null
          if (deliveryKey && this.store.getDeliveredReqs()[deliveryKey]) continue
          const tickets = this.store.getTypingTickets()
          if (!tickets[fromUserId]) {
            const cfgResp = await getConfig({
              baseUrl,
              token,
              ilinkUserId: fromUserId,
              contextToken: msg.context_token,
              fetchFn: this.fetchFn
            }).catch(() => null)
            if (cfgResp?.typing_ticket) {
              this.store.setTypingTicket(fromUserId, cfgResp.typing_ticket)
              tickets[fromUserId] = cfgResp.typing_ticket
            }
          }
          if (tickets[fromUserId]) {
            this.startTypingKeeper(baseUrl, token, fromUserId, tickets[fromUserId])
          }

          const direct = cfg.routingMode === 'direct'
          const recipient = direct ? targetBot : entryBot
          const prompt = [
            '📱 微信消息',
            ...(quoteSummary ? [`引用：${quoteSummary}`] : []),
            ...downloaded.map(file => `附件：${file.path}`),
            effectiveText || '请查看附件。',
            `如需回传附件，可使用 ${this.cliPath} 的 send --file 命令。`,
            ...(!direct && targetBot !== entryBot ? [`请向 ${targetBot} 咨询，再汇总答复。`] : [])
          ].join('\n')
          let transmitting = false
          try {
            this.store.appendActivity({
              timestamp: Date.now(), direction: 'inbound', botName: targetBot,
              snippet: (effectiveText || `[${downloaded.length} 个附件]`).slice(0, 80), status: 'ok'
            })
            this.emit()
            const body = await this.askChat(recipient, direct, prompt, signal)
            if (signal.aborted) return
            const bound = this.store.getAccount()
            if (bound?.ownerUserId !== fromUserId || bound.botToken !== token || bound.accountId !== account.accountId) continue
            const reply = routeInfo.explicit || targetBot !== entryBot ? `【${targetBot}】\n${body}` : body
            if (deliveryKey) this.store.markDeliveredReq(deliveryKey)
            transmitting = true
            await sendText({
              baseUrl, token, to: fromUserId, text: reply, contextToken: msg.context_token, fetchFn: this.fetchFn
            })
            this.store.appendActivity({
              timestamp: Date.now(), direction: 'outbound', botName: targetBot, snippet: body.slice(0, 80), status: 'ok'
            })
          } catch (err) {
            if (signal.aborted) return
            const detail = err instanceof Error && /^(Orca |未找到|无法确认|等待 Orca)/.test(err.message)
              ? err.message.split('\n')[0].slice(0, 80) : '桥接接口异常'
            this.log(`回传失败：${detail}`)
            this.store.appendActivity({
              timestamp: Date.now(), direction: 'system', botName: targetBot,
              snippet: transmitting ? '微信发送结果未确认' : detail, status: 'error'
            })
          } finally {
            if (!signal.aborted) await this.stopTypingNow(baseUrl, token, fromUserId)
            this.emit()
          }
        }
        if (!signal.aborted && getUpdatesBuf) this.store.saveSyncBuf(getUpdatesBuf)
        if ((resp.msgs?.length ?? 0) === 0 && Date.now() - pollStartedAt < 100) {
          await sleep(100, signal)
        }
      } catch (err) {
        if (signal.aborted) break
        consecutiveFailures += 1
        this.log(`getUpdates loop exception (${consecutiveFailures}): ${String(err)}`)
        await sleep(consecutiveFailures >= 3 ? 30_000 : 2_000, signal)
        if (consecutiveFailures >= 3) consecutiveFailures = 0
      }
    }
  }
}
