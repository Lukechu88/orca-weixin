import crypto from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
export const DEFAULT_BOT_TYPE = '3'
export const STALE_TOKEN_ERRCODE = -14

const CHANNEL_VERSION = '2.4.10'
const ILINK_APP_ID = 'bot'
const ILINK_APP_CLIENT_VERSION = ((2 & 0xff) << 16) | ((4 & 0xff) << 8) | (10 & 0xff)
const DEFAULT_BOT_AGENT = 'OpenClaw'

const DEFAULT_LONG_POLL_TIMEOUT_MS = 35_000
const DEFAULT_API_TIMEOUT_MS = 15_000
const DEFAULT_CONFIG_TIMEOUT_MS = 10_000

export const UploadMediaType = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
  VOICE: 4
} as const

export const MessageType = {
  NONE: 0,
  USER: 1,
  BOT: 2
} as const

export const MessageItemType = {
  NONE: 0,
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5
} as const

export const MessageState = {
  NEW: 0,
  GENERATING: 1,
  FINISH: 2
} as const

export const TypingStatus = {
  TYPING: 1,
  CANCEL: 2
} as const

export type FetchLike = typeof fetch

export interface MediaRef {
  encrypt_query_param?: string
  full_url?: string
  aes_key?: string
  encrypt_type?: number
}

export interface RefMessagePartialText {
  start?: string
  end?: string
  startindex?: number
  endindex?: number
  quotemd5?: string
}

export interface RefMessageItem {
  type?: number
  create_time_ms?: number
  update_time_ms?: number
  is_completed?: boolean
  msg_id?: string
  svr_id?: string
  text_item?: { text?: string }
  button_item_list?: unknown[]
  at_bot_username_list?: unknown[]
}

export interface RefMessage {
  title?: string
  svr_id?: string
  msg_id?: string
  message_item?: RefMessageItem
  partial_text?: RefMessagePartialText
}

export interface WeixinMessageItem {
  type: number
  msg_id?: string
  svr_id?: string
  text_item?: { text?: string }
  voice_item?: { text?: string }
  image_item?: { media?: MediaRef; aeskey?: string; mid_size?: number }
  file_item?: { media?: MediaRef; file_name?: string; len?: string }
  video_item?: { media?: MediaRef; video_size?: number }
  ref_msg?: RefMessage
}

export interface WeixinMessage {
  message_id?: string
  svr_id?: string
  seq?: number
  create_time_ms?: number
  from_user_id?: string
  to_user_id?: string
  message_type?: number
  context_token?: string
  item_list?: WeixinMessageItem[]
}

export interface QRCodeResponse {
  qrcode: string
  qrcode_img_content: string
  ret?: number
  errmsg?: string
}

export interface QRStatusResponse {
  status:
    | 'wait'
    | 'scaned'
    | 'scaned_but_redirect'
    | 'need_verifycode'
    | 'expired'
    | 'verify_code_blocked'
    | 'binded_redirect'
    | 'confirmed'
  redirect_host?: string
  ilink_bot_id?: string
  bot_token?: string
  baseurl?: string
  ilink_user_id?: string
  _transientError?: string
}

export interface GetUpdatesResponse {
  ret?: number
  errcode?: number
  errmsg?: string
  msgs?: WeixinMessage[]
  get_updates_buf?: string
  longpolling_timeout_ms?: number
}

export interface DownloadedMedia {
  kind: 'image' | 'file' | 'video'
  path: string
  fileName?: string
}

export interface ExtractedQuote {
  refId?: string
  summary: string
  partial?: RefMessagePartialText
}

export interface ExtractedMessageContent {
  text: string
  quoteSummary: string
  quote?: ExtractedQuote
  mediaItems: WeixinMessageItem[]
}

export interface SentTextResult {
  clientId: string
  serverMessageId?: string
  text: string
}

export interface SendTextOptions {
  baseUrl?: string
  token: string
  to: string
  text: string
  contextToken?: string
  fetchFn?: FetchLike
  /** Called as soon as each chunk is accepted, so a later chunk failure cannot lose earlier IDs. */
  onSent?: (result: SentTextResult) => void
}

export function buildBaseInfo(): { channel_version: string; bot_agent: string } {
  return {
    channel_version: CHANNEL_VERSION,
    bot_agent: DEFAULT_BOT_AGENT
  }
}

function ensureTrailingSlash(url: string): string {
  return url.endsWith('/') ? url : `${url}/`
}

function randomWechatUin(): string {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uint32), 'utf-8').toString('base64')
}

function buildCommonHeaders(): Record<string, string> {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(ILINK_APP_CLIENT_VERSION)
  }
}

function buildPostHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomWechatUin(),
    ...buildCommonHeaders()
  }
  if (token?.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`
  }
  return headers
}

const LOSSLESS_ID_FIELDS = new Set(['message_id', 'msg_id', 'svr_id'])

/**
 * Lossless uint64 JSON parser for WeChat iLink API responses.
 * Converts raw integer values of `message_id`, `msg_id`, and `svr_id` into decimal strings
 * before `JSON.parse` so 64-bit unsigned IDs never lose precision in IEEE 754 floats.
 */
export function parseWeixinApiJson<T = Record<string, unknown>>(rawText: string): T {
  let output = ''
  let index = 0
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++]
      continue
    }
    const stringStart = index
    index++
    let escaped = false
    while (index < rawText.length) {
      const ch = rawText[index++]
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') break
    }
    const stringToken = rawText.slice(stringStart, index)
    output += stringToken

    let cursor = index
    while (/\s/.test(rawText[cursor] ?? '')) cursor++
    if (rawText[cursor] !== ':') continue

    let key: unknown
    try {
      key = JSON.parse(stringToken)
    } catch {
      continue
    }
    if (typeof key !== 'string' || !LOSSLESS_ID_FIELDS.has(key)) continue

    output += rawText.slice(index, cursor + 1)
    cursor++
    while (/\s/.test(rawText[cursor] ?? '')) {
      output += rawText[cursor++]
    }
    const numberStart = cursor
    if (rawText[cursor] === '-') cursor++
    while (/\d/.test(rawText[cursor] ?? '')) cursor++
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === '-')) {
      output += `"${rawText.slice(numberStart, cursor)}"`
      index = cursor
    } else {
      index = numberStart
    }
  }
  return JSON.parse(output) as T
}

export async function apiGetFetch(opts: {
  baseUrl: string
  endpoint: string
  timeoutMs?: number
  abortSignal?: AbortSignal
  fetchFn?: FetchLike
}): Promise<string> {
  const { baseUrl, endpoint, timeoutMs, abortSignal, fetchFn = fetch } = opts
  const url = new URL(endpoint, ensureTrailingSlash(baseUrl))
  const controller = new AbortController()
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined
  const onAbort = () => controller.abort()
  if (abortSignal) {
    if (abortSignal.aborted) controller.abort()
    else abortSignal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const res = await fetchFn(url.toString(), {
      method: 'GET',
      headers: buildCommonHeaders(),
      signal: controller.signal
    })
    const rawText = await res.text()
    if (!res.ok) {
      throw new Error(`GET ${endpoint} HTTP ${res.status}: ${rawText}`)
    }
    return rawText
  } finally {
    if (timer) clearTimeout(timer)
    if (abortSignal) abortSignal.removeEventListener('abort', onAbort)
  }
}

export async function apiPostFetch(opts: {
  baseUrl: string
  endpoint: string
  body: string
  token?: string
  timeoutMs?: number
  abortSignal?: AbortSignal
  fetchFn?: FetchLike
}): Promise<string> {
  const { baseUrl, endpoint, body, token, timeoutMs, abortSignal, fetchFn = fetch } = opts
  const url = new URL(endpoint, ensureTrailingSlash(baseUrl))
  const controller = new AbortController()
  const timer = timeoutMs ? setTimeout(() => controller.abort(), timeoutMs) : undefined
  const onAbort = () => controller.abort()
  if (abortSignal) {
    if (abortSignal.aborted) controller.abort()
    else abortSignal.addEventListener('abort', onAbort, { once: true })
  }
  try {
    const res = await fetchFn(url.toString(), {
      method: 'POST',
      headers: buildPostHeaders(token),
      body,
      signal: controller.signal
    })
    const rawText = await res.text()
    if (!res.ok) {
      throw new Error(`POST ${endpoint} HTTP ${res.status}: ${rawText}`)
    }
    return rawText
  } finally {
    if (timer) clearTimeout(timer)
    if (abortSignal) abortSignal.removeEventListener('abort', onAbort)
  }
}

export async function fetchQRCode(
  opts: {
    baseUrl?: string
    botType?: string
    localTokens?: string[]
    fetchFn?: FetchLike
  } = {}
): Promise<QRCodeResponse> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    botType = DEFAULT_BOT_TYPE,
    localTokens = [],
    fetchFn = fetch
  } = opts
  const rawText = await apiPostFetch({
    baseUrl,
    endpoint: `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    body: JSON.stringify({ local_token_list: localTokens }),
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    fetchFn
  })
  return JSON.parse(rawText) as QRCodeResponse
}

export async function pollQRStatus(opts: {
  baseUrl?: string
  qrcode: string
  verifyCode?: string
  abortSignal?: AbortSignal
  fetchFn?: FetchLike
}): Promise<QRStatusResponse> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    qrcode,
    verifyCode,
    abortSignal,
    fetchFn = fetch
  } = opts
  try {
    let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`
    if (verifyCode) {
      endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`
    }
    const rawText = await apiGetFetch({
      baseUrl,
      endpoint,
      timeoutMs: DEFAULT_LONG_POLL_TIMEOUT_MS,
      abortSignal,
      fetchFn
    })
    return JSON.parse(rawText) as QRStatusResponse
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { status: 'wait' }
    }
    return { status: 'wait', _transientError: String(err) }
  }
}

export async function getUpdates(opts: {
  baseUrl?: string
  token: string
  getUpdatesBuf?: string
  timeoutMs?: number
  abortSignal?: AbortSignal
  fetchFn?: FetchLike
}): Promise<GetUpdatesResponse> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    token,
    getUpdatesBuf = '',
    timeoutMs = DEFAULT_LONG_POLL_TIMEOUT_MS,
    abortSignal,
    fetchFn = fetch
  } = opts
  try {
    const rawText = await apiPostFetch({
      baseUrl,
      endpoint: 'ilink/bot/getupdates',
      body: JSON.stringify({
        get_updates_buf: getUpdatesBuf ?? '',
        base_info: buildBaseInfo()
      }),
      token,
      timeoutMs,
      abortSignal,
      fetchFn
    })
    return parseWeixinApiJson<GetUpdatesResponse>(rawText)
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf }
    }
    throw err
  }
}

export async function notifyStart(opts: {
  baseUrl?: string
  token: string
  fetchFn?: FetchLike
}): Promise<Record<string, unknown>> {
  const { baseUrl = DEFAULT_BASE_URL, token, fetchFn = fetch } = opts
  const rawText = await apiPostFetch({
    baseUrl,
    endpoint: 'ilink/bot/msg/notifystart',
    body: JSON.stringify({ base_info: buildBaseInfo() }),
    token,
    timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
    fetchFn
  })
  return JSON.parse(rawText) as Record<string, unknown>
}

export async function notifyStop(opts: {
  baseUrl?: string
  token: string
  fetchFn?: FetchLike
}): Promise<Record<string, unknown>> {
  const { baseUrl = DEFAULT_BASE_URL, token, fetchFn = fetch } = opts
  const rawText = await apiPostFetch({
    baseUrl,
    endpoint: 'ilink/bot/msg/notifystop',
    body: JSON.stringify({ base_info: buildBaseInfo() }),
    token,
    timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
    fetchFn
  })
  return JSON.parse(rawText) as Record<string, unknown>
}

export async function getConfig(opts: {
  baseUrl?: string
  token: string
  ilinkUserId: string
  contextToken?: string
  fetchFn?: FetchLike
}): Promise<{ typing_ticket?: string; [key: string]: unknown }> {
  const { baseUrl = DEFAULT_BASE_URL, token, ilinkUserId, contextToken, fetchFn = fetch } = opts
  const rawText = await apiPostFetch({
    baseUrl,
    endpoint: 'ilink/bot/getconfig',
    body: JSON.stringify({
      ilink_user_id: ilinkUserId,
      context_token: contextToken,
      base_info: buildBaseInfo()
    }),
    token,
    timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
    fetchFn
  })
  return JSON.parse(rawText) as { typing_ticket?: string; [key: string]: unknown }
}

export async function sendTyping(opts: {
  baseUrl?: string
  token: string
  ilinkUserId: string
  typingTicket: string
  status?: number
  fetchFn?: FetchLike
}): Promise<void> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    token,
    ilinkUserId,
    typingTicket,
    status = TypingStatus.TYPING,
    fetchFn = fetch
  } = opts
  if (!typingTicket || !ilinkUserId) return
  await apiPostFetch({
    baseUrl,
    endpoint: 'ilink/bot/sendtyping',
    body: JSON.stringify({
      ilink_user_id: ilinkUserId,
      typing_ticket: typingTicket,
      status,
      base_info: buildBaseInfo()
    }),
    token,
    timeoutMs: DEFAULT_CONFIG_TIMEOUT_MS,
    fetchFn
  })
}

function generateClientId(): string {
  return `orca-weixin-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`
}

export function splitLongText(text: string, maxChars = 3600): string[] {
  if (text.length <= maxChars) return [text]
  const chunks: string[] = []
  let rest = text
  while (rest.length > maxChars) {
    let idx = rest.lastIndexOf('\n\n', maxChars)
    if (idx < maxChars * 0.4) idx = rest.lastIndexOf('\n', maxChars)
    if (idx < maxChars * 0.4) idx = maxChars
    chunks.push(rest.slice(0, idx).trimEnd())
    rest = rest.slice(idx).trimStart()
  }
  if (rest) chunks.push(rest)
  return chunks
}

export async function sendMessageItem(opts: {
  baseUrl?: string
  token: string
  to: string
  item: WeixinMessageItem
  contextToken?: string
  fetchFn?: FetchLike
}): Promise<{ clientId: string; serverMessageId?: string }> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    token,
    to,
    item,
    contextToken,
    fetchFn = fetch
  } = opts
  const clientId = generateClientId()
  const rawText = await apiPostFetch({
    baseUrl,
    endpoint: 'ilink/bot/sendmessage',
    body: JSON.stringify({
      msg: {
        from_user_id: '',
        to_user_id: to,
        client_id: clientId,
        message_type: MessageType.BOT,
        message_state: MessageState.FINISH,
        item_list: [item],
        context_token: contextToken || undefined
      },
      base_info: buildBaseInfo()
    }),
    token,
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    fetchFn
  })
  const resp = parseWeixinApiJson<{ ret?: number; errmsg?: string; message_id?: string }>(rawText)
  if (resp.ret && resp.ret !== 0) {
    throw new Error(`sendMessage ret=${resp.ret} errmsg=${resp.errmsg ?? '(none)'}`)
  }
  return { clientId, serverMessageId: resp.message_id }
}

export async function sendText(opts: SendTextOptions): Promise<SentTextResult[]> {
  const { baseUrl = DEFAULT_BASE_URL, token, to, text, contextToken, fetchFn = fetch, onSent } = opts
  const chunks = splitLongText(String(text ?? '').trim())
  const results: SentTextResult[] = []
  for (const chunk of chunks) {
    if (!chunk) continue
    const r = await sendMessageItem({
      baseUrl,
      token,
      to,
      item: { type: MessageItemType.TEXT, text_item: { text: chunk } },
      contextToken,
      fetchFn
    })
    const result: SentTextResult = { ...r, text: chunk }
    results.push(result)
    if (onSent) {
      try {
        onSent(result)
      } catch {}
    }
  }
  return results
}

// ---------------------------------------------------------------------------
// AES-128-ECB Media Upload & Download
// ---------------------------------------------------------------------------

export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

function aesEcbPaddedSize(plaintextSize: number): number {
  return Math.ceil((plaintextSize + 1) / 16) * 16
}

export function parseAesKey(aesKeyBase64: string): Buffer {
  const decoded = Buffer.from(aesKeyBase64, 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex')
  }
  throw new Error(`Unsupported aes_key format (decoded length=${decoded.length})`)
}

export function detectUploadMediaType(filePath: string): number {
  const ext = path.extname(filePath).toLowerCase()
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'].includes(ext)) {
    return UploadMediaType.IMAGE
  }
  if (['.mp4', '.mov', '.m4v'].includes(ext)) {
    return UploadMediaType.VIDEO
  }
  return UploadMediaType.FILE
}

export async function sendMediaFile(opts: {
  baseUrl?: string
  cdnBaseUrl?: string
  token: string
  to: string
  filePath: string
  contextToken?: string
  fetchFn?: FetchLike
}): Promise<{ clientId: string; serverMessageId?: string }> {
  const {
    baseUrl = DEFAULT_BASE_URL,
    cdnBaseUrl = DEFAULT_CDN_BASE_URL,
    token,
    to,
    filePath,
    contextToken,
    fetchFn = fetch
  } = opts
  const plaintext = await fsp.readFile(filePath)
  const rawsize = plaintext.length
  const rawfilemd5 = crypto.createHash('md5').update(plaintext).digest('hex')
  const filesize = aesEcbPaddedSize(rawsize)
  const filekey = crypto.randomBytes(16).toString('hex')
  const aeskey = crypto.randomBytes(16)
  const aeskeyHex = aeskey.toString('hex')
  const mediaType = detectUploadMediaType(filePath)

  const rawUploadResp = await apiPostFetch({
    baseUrl,
    endpoint: 'ilink/bot/getuploadurl',
    body: JSON.stringify({
      filekey,
      media_type: mediaType,
      to_user_id: to,
      rawsize,
      rawfilemd5,
      filesize,
      no_need_thumb: true,
      aeskey: aeskeyHex,
      base_info: buildBaseInfo()
    }),
    token,
    timeoutMs: DEFAULT_API_TIMEOUT_MS,
    fetchFn
  })
  const uploadResp = JSON.parse(rawUploadResp) as {
    upload_full_url?: string
    upload_param?: string
  }
  const cdnUrl = uploadResp.upload_full_url?.trim()
    ? uploadResp.upload_full_url.trim()
    : uploadResp.upload_param
      ? `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadResp.upload_param)}&filekey=${encodeURIComponent(filekey)}`
      : null

  if (!cdnUrl) {
    throw new Error(`getUploadUrl returned no upload URL: ${rawUploadResp}`)
  }

  const ciphertext = encryptAesEcb(plaintext, aeskey)
  const cdnRes = await fetchFn(cdnUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: new Uint8Array(ciphertext)
  })
  if (!cdnRes.ok) {
    const errText = await cdnRes.text().catch(() => '')
    throw new Error(`CDN upload failed (${cdnRes.status}): ${errText}`)
  }
  const downloadEncryptedQueryParam = cdnRes.headers.get('x-encrypted-param')
  if (!downloadEncryptedQueryParam) {
    throw new Error('CDN upload response missing x-encrypted-param header')
  }

  const mediaRef: MediaRef = {
    encrypt_query_param: downloadEncryptedQueryParam,
    aes_key: Buffer.from(aeskeyHex, 'utf-8').toString('base64'),
    encrypt_type: 1
  }

  let item: WeixinMessageItem
  if (mediaType === UploadMediaType.IMAGE) {
    item = {
      type: MessageItemType.IMAGE,
      image_item: { media: mediaRef, mid_size: filesize }
    }
  } else if (mediaType === UploadMediaType.VIDEO) {
    item = {
      type: MessageItemType.VIDEO,
      video_item: { media: mediaRef, video_size: filesize }
    }
  } else {
    item = {
      type: MessageItemType.FILE,
      file_item: {
        media: mediaRef,
        file_name: path.basename(filePath),
        len: String(rawsize)
      }
    }
  }

  return sendMessageItem({ baseUrl, token, to, item, contextToken, fetchFn })
}

function guessImageExt(buf: Buffer): string {
  if (buf[0] === 0x89 && buf[1] === 0x50) return '.png'
  if (buf[0] === 0xff && buf[1] === 0xd8) return '.jpg'
  if (buf[0] === 0x47 && buf[1] === 0x49) return '.gif'
  if (buf.subarray(8, 12).toString('ascii') === 'WEBP') return '.webp'
  return '.jpg'
}

export async function downloadInboundMedia(
  item: WeixinMessageItem,
  inboundDir: string,
  cdnBaseUrl = DEFAULT_CDN_BASE_URL,
  fetchFn: FetchLike = fetch
): Promise<DownloadedMedia | null> {
  await fsp.mkdir(inboundDir, { recursive: true, mode: 0o700 })
  const stamp = `${Date.now()}-${crypto.randomBytes(3).toString('hex')}`

  if (item.type === MessageItemType.IMAGE && item.image_item?.media) {
    const img = item.image_item
    const url =
      img.media.full_url ||
      (img.media.encrypt_query_param
        ? `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(img.media.encrypt_query_param)}`
        : null)
    if (!url) return null
    const res = await fetchFn(url)
    if (!res.ok) throw new Error(`Image CDN download HTTP ${res.status}`)
    let buf: Buffer = Buffer.from(await res.arrayBuffer())
    const aesKeyB64 = img.aeskey
      ? Buffer.from(img.aeskey, 'hex').toString('base64')
      : img.media.aes_key
    if (aesKeyB64) {
      buf = decryptAesEcb(buf, parseAesKey(aesKeyB64))
    }
    const outPath = path.join(inboundDir, `img-${stamp}${guessImageExt(buf)}`)
    fs.writeFileSync(outPath, buf, { mode: 0o600 })
    return { kind: 'image', path: outPath }
  }

  if (item.type === MessageItemType.FILE && item.file_item?.media) {
    const f = item.file_item
    const url =
      f.media.full_url ||
      (f.media.encrypt_query_param
        ? `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(f.media.encrypt_query_param)}`
        : null)
    if (!url || !f.media.aes_key) return null
    const res = await fetchFn(url)
    if (!res.ok) throw new Error(`File CDN download HTTP ${res.status}`)
    const buf = decryptAesEcb(Buffer.from(await res.arrayBuffer()), parseAesKey(f.media.aes_key))
    const safeName = (f.file_name || 'attachment.bin').replace(/[\\/]/g, '_')
    const outPath = path.join(inboundDir, `${stamp}-${safeName}`)
    fs.writeFileSync(outPath, buf, { mode: 0o600 })
    return { kind: 'file', path: outPath, fileName: f.file_name }
  }

  if (item.type === MessageItemType.VIDEO && item.video_item?.media) {
    const v = item.video_item
    const url =
      v.media.full_url ||
      (v.media.encrypt_query_param
        ? `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(v.media.encrypt_query_param)}`
        : null)
    if (!url || !v.media.aes_key) return null
    const res = await fetchFn(url)
    if (!res.ok) throw new Error(`Video CDN download HTTP ${res.status}`)
    const buf = decryptAesEcb(Buffer.from(await res.arrayBuffer()), parseAesKey(v.media.aes_key))
    const outPath = path.join(inboundDir, `vid-${stamp}.mp4`)
    fs.writeFileSync(outPath, buf, { mode: 0o600 })
    return { kind: 'video', path: outPath }
  }

  return null
}

function normalizeRefId(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed || undefined
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function parsePartialText(raw: unknown): RefMessagePartialText | undefined {
  if (raw === undefined) return undefined
  // Presence of partial_text (even empty object / unknown fields / wrong type / null)
  // must keep the quote marked as partial, never degrade it to a full quote.
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const source = raw as Record<string, unknown>
  const partial: RefMessagePartialText = {}
  if (typeof source.start === 'string') partial.start = source.start
  if (typeof source.end === 'string') partial.end = source.end
  if (typeof source.startindex === 'number' && Number.isFinite(source.startindex)) {
    partial.startindex = source.startindex
  }
  if (typeof source.endindex === 'number' && Number.isFinite(source.endindex)) {
    partial.endindex = source.endindex
  }
  if (typeof source.quotemd5 === 'string' && source.quotemd5.trim()) {
    partial.quotemd5 = source.quotemd5.trim().toLowerCase()
  }
  return partial
}

function md5Hex(text: string): string {
  return crypto.createHash('md5').update(text, 'utf-8').digest('hex')
}

/**
 * Reconstructs a partial-quote selection from the cached full message text.
 * Current WeChat clients send only boundary characters plus quotemd5 (startindex/endindex
 * are commonly 0), so every candidate between start/end boundary pairs is verified by MD5.
 * Without quotemd5 the entire candidate set must be unambiguous; startindex/endindex only
 * act as a consistency hint, because their exact protocol semantics are unverified.
 */
export function reconstructPartialQuote(
  fullText: string,
  partial: RefMessagePartialText | undefined | null
): string | null {
  if (typeof fullText !== 'string' || !fullText) return null
  if (fullText.length > 16_000) return null
  if (!partial || typeof partial !== 'object') return null
  const start = typeof partial.start === 'string' ? partial.start : ''
  const end = typeof partial.end === 'string' ? partial.end : ''
  const expectedMd5 = typeof partial.quotemd5 === 'string' ? partial.quotemd5.trim().toLowerCase() : ''

  let indexHint: string | null = null
  if (
    typeof partial.startindex === 'number' &&
    typeof partial.endindex === 'number' &&
    Number.isInteger(partial.startindex) &&
    Number.isInteger(partial.endindex) &&
    partial.startindex >= 0 &&
    partial.endindex > partial.startindex &&
    partial.endindex <= fullText.length
  ) {
    const indexed = fullText.slice(partial.startindex, partial.endindex)
    if ((!start || indexed.startsWith(start)) && (!end || indexed.endsWith(end))) {
      if (expectedMd5) {
        if (md5Hex(indexed) === expectedMd5) return indexed
      } else {
        indexHint = indexed
      }
    }
  }

  if (!start || !end) return null
  let startPos = fullText.indexOf(start)
  let checked = 0
  const maxCandidates = 20_000
  let uniqueCandidate: string | null = null
  while (startPos !== -1) {
    let endPos = fullText.indexOf(end, startPos)
    while (endPos !== -1) {
      const candidate = fullText.slice(startPos, endPos + end.length)
      if (expectedMd5) {
        if (md5Hex(candidate) === expectedMd5) return candidate
      } else if (uniqueCandidate === null) {
        uniqueCandidate = candidate
      } else if (candidate !== uniqueCandidate) {
        // Ambiguous without MD5: reject instead of letting an index hint pick a broad span.
        return null
      }
      checked += 1
      if (checked >= maxCandidates) return null
      endPos = fullText.indexOf(end, endPos + 1)
    }
    startPos = fullText.indexOf(start, startPos + 1)
  }
  if (expectedMd5) return null
  if (uniqueCandidate === null) return null
  if (indexHint !== null && indexHint !== uniqueCandidate) return null
  return uniqueCandidate
}

export function extractMessageContent(msg: WeixinMessage): ExtractedMessageContent {
  const texts: string[] = []
  let quoteSummary = ''
  let quote: ExtractedQuote | undefined
  const mediaItems: WeixinMessageItem[] = []

  for (const item of msg.item_list ?? []) {
    if (item.ref_msg) {
      const ref = item.ref_msg
      const parts: string[] = []
      if (typeof ref.title === 'string' && ref.title.trim()) parts.push(ref.title.trim())
      const inlineText = ref.message_item?.text_item?.text
      if (typeof inlineText === 'string' && inlineText) {
        parts.push(inlineText)
      }
      const inlineSummary = parts.join(' | ')
      const refId =
        normalizeRefId(ref.message_item?.msg_id) ??
        normalizeRefId(ref.svr_id) ??
        normalizeRefId(ref.msg_id)
      const partial = parsePartialText(ref.partial_text)
      if (inlineSummary || refId || partial) {
        const candidate: ExtractedQuote = {
          ...(refId ? { refId } : {}),
          summary: inlineSummary,
          ...(partial ? { partial } : {})
        }
        if (inlineSummary) {
          quoteSummary = inlineSummary
          quote = candidate
        } else if (!quote) {
          quote = candidate
        }
      }
    }
    if (item.type === MessageItemType.TEXT && item.text_item?.text != null) {
      texts.push(String(item.text_item.text))
    } else if (item.type === MessageItemType.VOICE) {
      if (typeof item.voice_item?.text === 'string' && item.voice_item.text) {
        texts.push(`[语音转文字] ${item.voice_item.text}`)
      } else {
        texts.push('[收到一条语音消息，微信未附带转写文本]')
      }
    } else if (
      item.type === MessageItemType.IMAGE ||
      item.type === MessageItemType.FILE ||
      item.type === MessageItemType.VIDEO
    ) {
      mediaItems.push(item)
    }
  }

  return {
    text: texts.join('\n').trim(),
    quoteSummary,
    ...(quote ? { quote } : {}),
    mediaItems
  }
}
