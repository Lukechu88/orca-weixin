import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_SESSION_POLICY,
  type ActivityEntry,
  type BridgeConfigView,
  type ConfigUpdateInput,
  type SessionPolicy
} from './protocol'

function normalizePolicy(raw?: Partial<SessionPolicy>, base = DEFAULT_SESSION_POLICY): SessionPolicy {
  const integer = (value: unknown, min: number, max: number, fallback: number) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max ? value : fallback
  return {
    idleMinutes: integer(raw?.idleMinutes, 0, 525600, base.idleMinutes),
    maxMessages: integer(raw?.maxMessages, 0, 1000000, base.maxMessages),
    dailyResetHour: integer(raw?.dailyResetHour, -1, 23, base.dailyResetHour),
    allowManualReset: typeof raw?.allowManualReset === 'boolean' ? raw.allowManualReset : base.allowManualReset
  }
}

export interface AccountRecord {
  accountId: string
  botToken: string
  baseUrl: string
  cdnBaseUrl: string
  ownerUserId: string
  savedAt: string
}

export interface PersistedBridgeConfig extends BridgeConfigView {
  terminalHandle?: string
}

export interface PendingReqMeta {
  botName: string
  explicit: boolean
  fromUserId: string
  createdAt: number
}

export interface PendingReqEntry extends PendingReqMeta {
  requestId: string
}

export type QuoteMediaKind = 'image' | 'file' | 'video' | 'voice'

export interface QuoteCacheEntry {
  role: 'in' | 'out'
  text: string
  ts: number
  mediaKind?: QuoteMediaKind
  fileName?: string
}

export type QuoteCache = Record<string, QuoteCacheEntry>

interface QuoteCachePendingEntry {
  accountId: string
  id: string
  entry: QuoteCacheEntry
}

const REQ_TTL_MS = 24 * 3600_000

const QUOTE_CACHE_FILE = 'quote-cache.json'
const QUOTE_CACHE_PENDING_DIR = 'quote-cache-pending'
const QUOTE_CACHE_MAX_ENTRIES = 2000
const QUOTE_CACHE_MAX_TEXT_CHARS = 16_000
const QUOTE_CACHE_MAX_TOTAL_CHARS = 2_000_000
const QUOTE_CACHE_TTL_MS = 30 * 24 * 3600_000

function accountIdOf(account: { accountId?: unknown } | null | undefined): string {
  return account && typeof account.accountId === 'string' ? account.accountId : ''
}

function isQuoteCacheEntry(value: unknown): value is QuoteCacheEntry {
  if (!value || typeof value !== 'object') return false
  const entry = value as Partial<QuoteCacheEntry>
  if (entry.role !== 'in' && entry.role !== 'out') return false
  if (typeof entry.text !== 'string' || entry.text.length > QUOTE_CACHE_MAX_TEXT_CHARS) return false
  if (typeof entry.ts !== 'number' || !Number.isFinite(entry.ts)) return false
  if (
    entry.mediaKind !== undefined &&
    entry.mediaKind !== 'image' &&
    entry.mediaKind !== 'file' &&
    entry.mediaKind !== 'video' &&
    entry.mediaKind !== 'voice'
  ) {
    return false
  }
  if (entry.fileName !== undefined && typeof entry.fileName !== 'string') return false
  return true
}

function isQuoteCachePendingEntry(value: unknown): value is QuoteCachePendingEntry {
  if (!value || typeof value !== 'object') return false
  const pending = value as Partial<QuoteCachePendingEntry>
  return (
    typeof pending.accountId === 'string' &&
    typeof pending.id === 'string' &&
    pending.id.length > 0 &&
    isQuoteCacheEntry(pending.entry)
  )
}

function pruneQuoteCache(cache: QuoteCache, now: number): QuoteCache {
  const kept: Array<[string, QuoteCacheEntry]> = []
  for (const [id, entry] of Object.entries(cache)) {
    if (!id || !isQuoteCacheEntry(entry)) continue
    if (now - entry.ts > QUOTE_CACHE_TTL_MS) continue
    kept.push([id, entry])
  }
  kept.sort((a, b) => b[1].ts - a[1].ts)
  const out: QuoteCache = Object.create(null) as QuoteCache
  let count = 0
  let totalChars = 0
  for (const [id, entry] of kept) {
    if (count >= QUOTE_CACHE_MAX_ENTRIES) break
    if (totalChars + entry.text.length > QUOTE_CACHE_MAX_TOTAL_CHARS) break
    out[id] = {
      role: entry.role,
      text: entry.text,
      ts: entry.ts,
      ...(entry.mediaKind ? { mediaKind: entry.mediaKind } : {}),
      ...(entry.fileName ? { fileName: entry.fileName } : {})
    }
    count += 1
    totalChars += entry.text.length
  }
  return out
}

function readAccountIdForCache(accountPath: string): { ok: boolean; accountId: string } {
  let rawText: string
  try {
    rawText = fs.readFileSync(accountPath, 'utf-8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return { ok: true, accountId: '' }
    return { ok: false, accountId: '' }
  }
  try {
    const parsed = JSON.parse(rawText) as { accountId?: unknown } | null
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, accountId: '' }
    }
    return { ok: true, accountId: typeof parsed.accountId === 'string' ? parsed.accountId : '' }
  } catch {
    return { ok: false, accountId: '' }
  }
}

function readQuoteCacheForMerge(filePath: string): { ok: boolean; cache: QuoteCache } {
  let rawText: string
  try {
    rawText = fs.readFileSync(filePath, 'utf-8')
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'ENOENT') return { ok: true, cache: Object.create(null) as QuoteCache }
    // Transient read error: skip this merge rather than overwriting history with an empty cache.
    return { ok: false, cache: Object.create(null) as QuoteCache }
  }
  try {
    const parsed = JSON.parse(rawText) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('invalid quote cache shape')
    }
    return { ok: true, cache: parsed as QuoteCache }
  } catch {
    // Corrupt cache: preserve the bytes for manual recovery and continue with a fresh cache.
    try {
      fs.renameSync(
        filePath,
        `${filePath}.corrupt-${Date.now()}-${process.pid}-${Math.random().toString(16).slice(2, 8)}`
      )
      return { ok: true, cache: Object.create(null) as QuoteCache }
    } catch {
      return { ok: false, cache: Object.create(null) as QuoteCache }
    }
  }
}

export function resolveDefaultStateDir(): string {
  if (process.env.ORCA_WEIXIN_STATE_DIR?.trim()) {
    return path.resolve(process.env.ORCA_WEIXIN_STATE_DIR.trim())
  }
  return path.join(os.homedir(), '.orca-weixin')
}

export class StateStore {
  readonly dir: string
  readonly inboundDir: string

  constructor(stateDir?: string) {
    this.dir = stateDir ? path.resolve(stateDir) : resolveDefaultStateDir()
    this.inboundDir = path.join(this.dir, 'inbound')
  }

  ensureDirs(): void {
    fs.mkdirSync(this.inboundDir, { recursive: true, mode: 0o700 })
    try {
      fs.chmodSync(this.dir, 0o700)
      fs.chmodSync(this.inboundDir, 0o700)
    } catch {}
  }

  filePath(name: string): string {
    return path.join(this.dir, name)
  }

  readJson<T>(name: string, fallback: T): T {
    const fp = this.filePath(name)
    try {
      if (!fs.existsSync(fp)) return fallback
      return JSON.parse(fs.readFileSync(fp, 'utf-8')) as T
    } catch {
      return fallback
    }
  }

  writeJsonSecure(name: string, data: unknown): void {
    this.ensureDirs()
    const fp = this.filePath(name)
    const tmp = `${fp}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 6)}`
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf-8', mode: 0o600 })
    fs.renameSync(tmp, fp)
    try {
      fs.chmodSync(fp, 0o600)
    } catch {}
  }

  deleteFile(name: string): void {
    try {
      fs.unlinkSync(this.filePath(name))
    } catch {}
  }

  getAccount(): AccountRecord | null {
    return this.readJson<AccountRecord | null>('account.json', null)
  }

  saveAccount(account: AccountRecord): void {
    const previous = this.getAccount()
    // Same account re-login (new savedAt/token) keeps the 30-day quote cache; only an
    // accountId change or first bind clears old chat text.
    const changed = accountIdOf(previous) !== accountIdOf(account)
    this.writeJsonSecure('account.json', account)
    if (changed) this.clearQuoteCache()
    if (changed || previous?.ownerUserId !== account.ownerUserId) this.deleteFile('sessions.json')
  }

  clearAccount(): void {
    this.deleteFile('account.json')
    this.deleteFile('sessions.json')
    this.deleteFile('sync-buf.json')
    this.deleteFile('context-tokens.json')
    this.deleteFile('typing-tickets.json')
    this.deleteFile('typing-active.json')
    this.deleteFile('pending-reqs.json')
    this.clearQuoteCache()
  }

  /** Remove cached chat text, corrupt/tmp leftovers, and undrained CLI pending files. */
  clearQuoteCache(): void {
    this.deleteFile(QUOTE_CACHE_FILE)
    try {
      for (const name of fs.readdirSync(this.dir)) {
        if (
          name.startsWith(`${QUOTE_CACHE_FILE}.corrupt-`) ||
          name.startsWith(`${QUOTE_CACHE_FILE}.tmp-`)
        ) {
          try {
            fs.unlinkSync(path.join(this.dir, name))
          } catch {}
        }
      }
    } catch {}
    try {
      fs.rmSync(this.filePath(QUOTE_CACHE_PENDING_DIR), { recursive: true, force: true })
    } catch {}
  }

  getConfig(): PersistedBridgeConfig {
    const raw = this.readJson<Partial<PersistedBridgeConfig>>('config.json', {})
    return {
      routingMode: raw.routingMode === 'direct' ? 'direct' : 'unified',
      sessionPolicy: normalizePolicy(raw.sessionPolicy),
      entryBot: typeof raw.entryBot === 'string' ? raw.entryBot : '',
      defaultBot: typeof raw.defaultBot === 'string' ? raw.defaultBot : '',
      autoStart: Boolean(raw.autoStart),
      ...(raw.terminalHandle ? { terminalHandle: raw.terminalHandle } : {})
    }
  }

  saveConfig(patch: ConfigUpdateInput & { terminalHandle?: string }): PersistedBridgeConfig {
    const current = this.getConfig()
    const next: PersistedBridgeConfig = {
      ...current,
      ...patch,
      sessionPolicy: normalizePolicy(patch.sessionPolicy, current.sessionPolicy)
    }
    this.writeJsonSecure('config.json', next)
    return next
  }

  getSyncBuf(): string {
    return this.readJson<{ get_updates_buf?: string }>('sync-buf.json', {}).get_updates_buf ?? ''
  }

  saveSyncBuf(buf: string): void {
    this.writeJsonSecure('sync-buf.json', { get_updates_buf: buf })
  }

  getContextTokens(): Record<string, string> {
    return this.readJson<Record<string, string>>('context-tokens.json', {})
  }

  setContextToken(userId: string, token: string): void {
    const tokens = this.getContextTokens()
    tokens[userId] = token
    this.writeJsonSecure('context-tokens.json', tokens)
  }

  getTypingTickets(): Record<string, string> {
    return this.readJson<Record<string, string>>('typing-tickets.json', {})
  }

  setTypingTicket(userId: string, ticket: string): void {
    const tickets = this.getTypingTickets()
    tickets[userId] = ticket
    this.writeJsonSecure('typing-tickets.json', tickets)
  }

  getDeliveredReqs(): Record<string, number> {
    return this.readJson<Record<string, number>>('delivered-reqs.json', {})
  }

  markDeliveredReq(reqId: string): void {
    const delivered = this.getDeliveredReqs()
    delivered[reqId] = Date.now()
    const cutoff = Date.now() - REQ_TTL_MS
    for (const k of Object.keys(delivered)) {
      if (delivered[k] < cutoff) delete delivered[k]
    }
    this.writeJsonSecure('delivered-reqs.json', delivered)
    this.removePendingReq(reqId)
  }

  /** Per-reply delivery record (keyed by reply message id) so every reply to a request is relayed once. */
  getDeliveredReplies(): Record<string, number> {
    return this.readJson<Record<string, number>>('delivered-replies.json', {})
  }

  markDeliveredReply(replyId: string): void {
    if (!replyId) return
    const delivered = this.getDeliveredReplies()
    delivered[replyId] = Date.now()
    const cutoff = Date.now() - REQ_TTL_MS
    for (const k of Object.keys(delivered)) {
      if (delivered[k] < cutoff) delete delivered[k]
    }
    this.writeJsonSecure('delivered-replies.json', delivered)
  }

  /** Request metadata kept after the first reply so later replies can still be routed. */
  getRelayReqs(): Record<string, PendingReqMeta> {
    const raw = this.readJson<Record<string, PendingReqMeta>>('relay-reqs.json', {})
    if (!raw || typeof raw !== 'object') return {}
    const cutoff = Date.now() - REQ_TTL_MS
    const active: Record<string, PendingReqMeta> = {}
    for (const [reqId, meta] of Object.entries(raw)) {
      if (!reqId || !meta || typeof meta !== 'object') continue
      if (typeof meta.createdAt === 'number' && meta.createdAt < cutoff) continue
      active[reqId] = {
        botName: String(meta.botName || ''),
        explicit: Boolean(meta.explicit),
        fromUserId: String(meta.fromUserId || ''),
        createdAt: typeof meta.createdAt === 'number' ? meta.createdAt : Date.now()
      }
    }
    return active
  }

  setRelayReq(reqId: string, meta: PendingReqMeta): void {
    if (!reqId) return
    const relay = this.getRelayReqs()
    relay[reqId] = meta
    this.writeJsonSecure('relay-reqs.json', relay)
  }

  getPendingReqs(): Record<string, PendingReqMeta> {
    const raw = this.readJson<Record<string, PendingReqMeta>>('pending-reqs.json', {})
    if (!raw || typeof raw !== 'object') return {}
    const delivered = this.getDeliveredReqs()
    const cutoff = Date.now() - REQ_TTL_MS
    const active: Record<string, PendingReqMeta> = {}
    for (const [reqId, meta] of Object.entries(raw)) {
      if (!reqId || !meta || typeof meta !== 'object') continue
      if (delivered[reqId]) continue
      if (typeof meta.createdAt === 'number' && meta.createdAt < cutoff) continue
      active[reqId] = {
        botName: String(meta.botName || ''),
        explicit: Boolean(meta.explicit),
        fromUserId: String(meta.fromUserId || ''),
        createdAt: typeof meta.createdAt === 'number' ? meta.createdAt : Date.now()
      }
    }
    return active
  }

  setPendingReq(reqId: string, meta: PendingReqMeta): void {
    if (!reqId) return
    const pending = this.getPendingReqs()
    pending[reqId] = meta
    this.writeJsonSecure('pending-reqs.json', pending)
  }

  removePendingReq(reqId: string): void {
    if (!reqId) return
    const raw = this.readJson<Record<string, PendingReqMeta>>('pending-reqs.json', {})
    if (!raw || !(reqId in raw)) return
    delete raw[reqId]
    this.writeJsonSecure('pending-reqs.json', raw)
  }

  clearPendingReqs(): void {
    this.deleteFile('pending-reqs.json')
  }

  // -------------------------------------------------------------------------
  // Local quote cache: referenced message IDs -> recent text/media summaries
  // -------------------------------------------------------------------------

  private writeMergedQuoteCache(incoming: QuoteCache): boolean {
    const fp = this.filePath(QUOTE_CACHE_FILE)
    const read = readQuoteCacheForMerge(fp)
    if (!read.ok) return false
    const merged: QuoteCache = Object.create(null) as QuoteCache
    for (const [id, entry] of Object.entries(read.cache)) {
      if (id && isQuoteCacheEntry(entry)) merged[id] = entry
    }
    for (const [id, entry] of Object.entries(incoming)) {
      if (id && isQuoteCacheEntry(entry)) merged[id] = entry
    }
    const next = pruneQuoteCache(merged, Date.now())
    try {
      for (const name of fs.readdirSync(this.dir)) {
        if (name.startsWith(`${QUOTE_CACHE_FILE}.tmp-`)) {
          try {
            fs.unlinkSync(path.join(this.dir, name))
          } catch {}
        }
      }
    } catch {}
    const tmp = `${fp}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
    try {
      fs.writeFileSync(tmp, JSON.stringify(next), { encoding: 'utf-8', mode: 0o600 })
      fs.renameSync(tmp, fp)
      try {
        fs.chmodSync(fp, 0o600)
      } catch {}
      return true
    } catch {
      try {
        fs.unlinkSync(tmp)
      } catch {}
      return false
    }
  }

  /**
   * Consume CLI pending files (quote-cache-pending/*.json) as the plugin's single writer.
   * Entries bound to another account are discarded; matching entries are merged into
   * quote-cache.json and their pending files are unlinked only after a successful write.
   */
  private drainQuoteCachePending(): void {
    const pendingDir = this.filePath(QUOTE_CACHE_PENDING_DIR)
    let names: string[]
    try {
      names = fs.readdirSync(pendingDir)
    } catch {
      return
    }
    const account = readAccountIdForCache(this.filePath('account.json'))
    if (!account.ok) return
    const currentAccountId = account.accountId
    const incoming: QuoteCache = Object.create(null) as QuoteCache
    const consumed: string[] = []
    for (const name of names.sort()) {
      if (name.startsWith('.') || !name.endsWith('.json')) continue
      const filePath = path.join(pendingDir, name)
      let rawText: string
      try {
        rawText = fs.readFileSync(filePath, 'utf-8')
      } catch {
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(rawText)
      } catch {
        parsed = null
      }
      if (!isQuoteCachePendingEntry(parsed)) {
        try {
          fs.unlinkSync(filePath)
        } catch {}
        continue
      }
      if (!currentAccountId || parsed.accountId !== currentAccountId) {
        try {
          fs.unlinkSync(filePath)
        } catch {}
        continue
      }
      incoming[parsed.id] = parsed.entry
      consumed.push(filePath)
    }
    if (consumed.length === 0) return
    if (!this.writeMergedQuoteCache(incoming)) return
    for (const filePath of consumed) {
      try {
        fs.unlinkSync(filePath)
      } catch {}
    }
  }

  getQuoteCacheEntry(id: string): QuoteCacheEntry | null {
    const key = typeof id === 'string' ? id.trim() : ''
    if (!key) return null
    this.drainQuoteCachePending()
    const raw = this.readJson<QuoteCache>(QUOTE_CACHE_FILE, {})
    const cache = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    if (!Object.prototype.hasOwnProperty.call(cache, key)) return null
    const entry = cache[key]
    if (!isQuoteCacheEntry(entry)) return null
    if (Date.now() - entry.ts > QUOTE_CACHE_TTL_MS) return null
    return entry
  }

  getQuoteCache(): QuoteCache {
    this.drainQuoteCachePending()
    const raw = this.readJson<QuoteCache>(QUOTE_CACHE_FILE, {})
    const cache = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    return pruneQuoteCache(cache, Date.now())
  }

  /**
   * Plugin-side cache write (single writer). CLI sends arrive via quote-cache-pending/.
   * When options.accountId is supplied, reject stale writes after logout/account switch.
   */
  mergeQuoteCacheEntries(entries: QuoteCache, options?: { accountId?: string }): void {
    if (!entries || typeof entries !== 'object') return
    const requestedAccountId = options?.accountId
    if (options && !requestedAccountId) return
    if (requestedAccountId) {
      const account = readAccountIdForCache(this.filePath('account.json'))
      if (!account.ok || !account.accountId || account.accountId !== requestedAccountId) return
    }
    const incoming: QuoteCache = Object.create(null) as QuoteCache
    for (const [id, entry] of Object.entries(entries)) {
      if (id && isQuoteCacheEntry(entry)) incoming[id] = entry
    }
    if (Object.keys(incoming).length === 0) return
    this.drainQuoteCachePending()
    this.writeMergedQuoteCache(incoming)
  }

  getActivity(limit = 20): ActivityEntry[] {
    const list = this.readJson<ActivityEntry[]>('activity.json', [])
    if (!Array.isArray(list)) return []
    return list.slice(0, limit)
  }

  appendActivity(entry: Omit<ActivityEntry, 'id'>): ActivityEntry {
    const list = this.readJson<ActivityEntry[]>('activity.json', [])
    const item: ActivityEntry = {
      id: `act-${Date.now()}-${Math.random().toString(16).slice(2, 7)}`,
      ...entry
    }
    const next = [item, ...(Array.isArray(list) ? list : [])].slice(0, 50)
    this.writeJsonSecure('activity.json', next)
    return item
  }

  clearActivity(): void {
    this.writeJsonSecure('activity.json', [])
  }
}
