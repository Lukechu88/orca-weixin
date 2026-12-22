import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { ActivityEntry, BridgeConfigView } from './protocol'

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

const REQ_TTL_MS = 24 * 3600_000

const QUOTE_CACHE_FILE = 'quote-cache.json'
const QUOTE_CACHE_LOCK_FILE = 'quote-cache.lock'
const QUOTE_CACHE_MAX_ENTRIES = 2000
const QUOTE_CACHE_TTL_MS = 30 * 24 * 3600_000
const QUOTE_CACHE_LOCK_STALE_MS = 5_000
const QUOTE_CACHE_LOCK_TIMEOUT_MS = 1_500
const quoteCacheWaitBuf = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  try {
    Atomics.wait(quoteCacheWaitBuf, 0, 0, ms)
  } catch {}
}

function isQuoteCacheEntry(value: unknown): value is QuoteCacheEntry {
  if (!value || typeof value !== 'object') return false
  const entry = value as Partial<QuoteCacheEntry>
  return (
    (entry.role === 'in' || entry.role === 'out') &&
    typeof entry.text === 'string' &&
    typeof entry.ts === 'number' &&
    Number.isFinite(entry.ts)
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
  const out: QuoteCache = {}
  for (const [id, entry] of kept.slice(0, QUOTE_CACHE_MAX_ENTRIES)) out[id] = entry
  return out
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
    this.writeJsonSecure('account.json', account)
  }

  clearAccount(): void {
    this.deleteFile('account.json')
    this.deleteFile('sync-buf.json')
    this.deleteFile('context-tokens.json')
    this.deleteFile('typing-tickets.json')
    this.deleteFile('typing-active.json')
    this.deleteFile('pending-reqs.json')
  }

  getConfig(): PersistedBridgeConfig {
    const raw = this.readJson<Partial<PersistedBridgeConfig>>('config.json', {})
    return {
      routingMode: raw.routingMode === 'direct' ? 'direct' : 'unified',
      entryBot: typeof raw.entryBot === 'string' ? raw.entryBot : '',
      defaultBot: typeof raw.defaultBot === 'string' ? raw.defaultBot : '',
      autoStart: Boolean(raw.autoStart),
      ...(raw.terminalHandle ? { terminalHandle: raw.terminalHandle } : {})
    }
  }

  saveConfig(patch: Partial<PersistedBridgeConfig>): PersistedBridgeConfig {
    const next: PersistedBridgeConfig = {
      ...this.getConfig(),
      ...patch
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

  getQuoteCacheEntry(id: string): QuoteCacheEntry | null {
    const key = typeof id === 'string' ? id.trim() : ''
    if (!key) return null
    const raw = this.readJson<QuoteCache>(QUOTE_CACHE_FILE, {})
    const cache = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    const entry = cache[key]
    if (!isQuoteCacheEntry(entry)) return null
    if (Date.now() - entry.ts > QUOTE_CACHE_TTL_MS) return null
    return entry
  }

  getQuoteCache(): QuoteCache {
    const raw = this.readJson<QuoteCache>(QUOTE_CACHE_FILE, {})
    const cache = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
    return pruneQuoteCache(cache, Date.now())
  }

  /**
   * Merge entries into quote-cache.json without losing concurrent updates from the CLI helper:
   * both writers take quote-cache.lock and re-read the file inside the lock before atomic rename.
   * Cache failures are best-effort and never break message handling.
   */
  mergeQuoteCacheEntries(entries: QuoteCache): void {
    if (!entries || typeof entries !== 'object') return
    const incoming = Object.entries(entries).filter(([id, entry]) => Boolean(id) && isQuoteCacheEntry(entry))
    if (incoming.length === 0) return
    try {
      this.ensureDirs()
    } catch {}

    const lockPath = this.filePath(QUOTE_CACHE_LOCK_FILE)
    const deadline = Date.now() + QUOTE_CACHE_LOCK_TIMEOUT_MS
    let lockFd: number | null = null
    try {
      while (true) {
        try {
          lockFd = fs.openSync(lockPath, 'wx', 0o600)
          break
        } catch (err) {
          const code = (err as NodeJS.ErrnoException)?.code
          if (code !== 'EEXIST') return
          try {
            const stat = fs.statSync(lockPath)
            if (Date.now() - stat.mtimeMs > QUOTE_CACHE_LOCK_STALE_MS) {
              fs.unlinkSync(lockPath)
              continue
            }
          } catch {}
          if (Date.now() >= deadline) return
          sleepSync(10)
        }
      }
      try {
        const raw = this.readJson<QuoteCache>(QUOTE_CACHE_FILE, {})
        const current = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
        const merged: QuoteCache = { ...current }
        for (const [id, entry] of incoming) merged[id] = entry
        const next = pruneQuoteCache(merged, Date.now())
        const fp = this.filePath(QUOTE_CACHE_FILE)
        const tmp = `${fp}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`
        try {
          fs.writeFileSync(tmp, JSON.stringify(next), { encoding: 'utf-8', mode: 0o600 })
          fs.renameSync(tmp, fp)
          try {
            fs.chmodSync(fp, 0o600)
          } catch {}
        } catch {
          try {
            fs.unlinkSync(tmp)
          } catch {}
        }
      } finally {
        try {
          if (lockFd !== null) fs.closeSync(lockFd)
        } catch {}
        try {
          fs.unlinkSync(lockPath)
        } catch {}
      }
    } catch {
      try {
        if (lockFd !== null) fs.closeSync(lockFd)
      } catch {}
    }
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
