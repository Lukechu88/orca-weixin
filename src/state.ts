import crypto from 'node:crypto'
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
const QUOTE_CACHE_CLAIMS_DIR = 'quote-cache.claims'
const QUOTE_CACHE_MAX_ENTRIES = 2000
const QUOTE_CACHE_MAX_TEXT_CHARS = 16_000
const QUOTE_CACHE_MAX_TOTAL_CHARS = 2_000_000
const QUOTE_CACHE_TTL_MS = 30 * 24 * 3600_000
const QUOTE_CACHE_WAIT_TIMEOUT_MS = 1_000
const QUOTE_CACHE_POLL_MS = 10
const QUOTE_CACHE_CLAIM_GRACE_MS = 2_000
const quoteCacheWaitBuf = new Int32Array(new SharedArrayBuffer(4))

function sleepSync(ms: number): void {
  try {
    Atomics.wait(quoteCacheWaitBuf, 0, 0, ms)
  } catch {}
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
    out[id] = entry
    count += 1
    totalChars += entry.text.length
  }
  return out
}

interface QuoteCacheClaim {
  id: string
  pid: number
  choosing: boolean
  number: number
  ts: number
}

interface LiveQuoteCacheClaim {
  path: string
  claim: QuoteCacheClaim
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    // EPERM means the process exists but cannot be signalled; treat it as alive.
    return (err as NodeJS.ErrnoException)?.code !== 'ESRCH'
  }
}

function writeQuoteCacheClaim(claimsDir: string, claim: QuoteCacheClaim): string | null {
  const finalPath = path.join(claimsDir, `claim-${claim.id}.json`)
  const tmpPath = path.join(
    claimsDir,
    `.claim-${claim.id}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
  )
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(claim), { encoding: 'utf-8', mode: 0o600 })
    let renamed = false
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, finalPath)
        renamed = true
        break
      } catch {
        sleepSync(2)
      }
    }
    if (!renamed) {
      try {
        fs.unlinkSync(tmpPath)
      } catch {}
      return null
    }
    return finalPath
  } catch {
    try {
      fs.unlinkSync(tmpPath)
    } catch {}
    return null
  }
}

function readLiveQuoteCacheClaims(claimsDir: string): LiveQuoteCacheClaim[] {
  let names: string[]
  try {
    names = fs.readdirSync(claimsDir)
  } catch {
    return []
  }
  const live: LiveQuoteCacheClaim[] = []
  const now = Date.now()
  for (const name of names) {
    if (!name.startsWith('claim-') || !name.endsWith('.json')) continue
    const filePath = path.join(claimsDir, name)
    let raw: string
    let mtimeMs: number
    try {
      raw = fs.readFileSync(filePath, 'utf-8')
      mtimeMs = fs.statSync(filePath).mtimeMs
    } catch {
      continue
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = null
    }
    const c = parsed && typeof parsed === 'object' ? (parsed as Partial<QuoteCacheClaim>) : null
    const valid =
      c !== null &&
      typeof c.id === 'string' &&
      c.id.length > 0 &&
      typeof c.pid === 'number' &&
      Number.isInteger(c.pid) &&
      c.pid > 0 &&
      typeof c.choosing === 'boolean' &&
      typeof c.number === 'number' &&
      Number.isFinite(c.number) &&
      c.number >= 0
    if (!valid) {
      // A published claim is written atomically; only remove malformed leftovers after a grace period.
      if (now - mtimeMs > QUOTE_CACHE_CLAIM_GRACE_MS) {
        try {
          fs.unlinkSync(filePath)
        } catch {}
      }
      continue
    }
    if (!isProcessAlive(c.pid)) {
      try {
        fs.unlinkSync(filePath)
      } catch {}
      continue
    }
    live.push({ path: filePath, claim: c as QuoteCacheClaim })
  }
  return live
}

/**
 * Lamport bakery mutual exclusion over per-writer claim files.
 * A claim file belongs to exactly one process and is never overwritten or deleted by another
 * live process; dead-process claims are recovered by PID liveness. This avoids the stale-lock
 * deletion race of path/mtime based locks.
 * Keep this protocol in sync with bin/orca-weixin.mjs.
 */
function withQuoteCacheClaim<T>(claimsDir: string, fn: () => T | null): T | null {
  let claimPath: string | null = null
  const id = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`
  const base = { id, pid: process.pid, ts: Date.now() }
  try {
    fs.mkdirSync(claimsDir, { recursive: true, mode: 0o700 })
    claimPath = writeQuoteCacheClaim(claimsDir, { ...base, choosing: true, number: 0 })
    if (!claimPath) return null
    const deadline = Date.now() + QUOTE_CACHE_WAIT_TIMEOUT_MS
    let maxNumber = 0
    for (const entry of readLiveQuoteCacheClaims(claimsDir)) {
      if (entry.claim.id === id) continue
      if (entry.claim.number > maxNumber) maxNumber = entry.claim.number
    }
    const myNumber = maxNumber + 1
    if (!writeQuoteCacheClaim(claimsDir, { ...base, choosing: false, number: myNumber })) {
      return null
    }
    while (true) {
      const claims = readLiveQuoteCacheClaims(claimsDir)
      let blocked = false
      for (const entry of claims) {
        if (entry.claim.id === id) continue
        if (entry.claim.choosing) {
          blocked = true
          break
        }
        if (
          entry.claim.number > 0 &&
          (entry.claim.number < myNumber ||
            (entry.claim.number === myNumber && entry.claim.id < id))
        ) {
          blocked = true
          break
        }
      }
      if (!blocked) break
      if (Date.now() >= deadline) return null
      sleepSync(QUOTE_CACHE_POLL_MS)
    }
    return fn()
  } catch {
    return null
  } finally {
    if (claimPath) {
      try {
        fs.unlinkSync(claimPath)
      } catch {}
    }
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
        `${filePath}.corrupt-${Date.now()}-${process.pid}-${crypto.randomBytes(3).toString('hex')}`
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
    if (
      previous?.accountId &&
      account.accountId &&
      previous.accountId !== account.accountId
    ) {
      this.clearQuoteCache()
    }
    this.writeJsonSecure('account.json', account)
  }

  clearAccount(): void {
    this.deleteFile('account.json')
    this.deleteFile('sync-buf.json')
    this.deleteFile('context-tokens.json')
    this.deleteFile('typing-tickets.json')
    this.deleteFile('typing-active.json')
    this.deleteFile('pending-reqs.json')
    this.clearQuoteCache()
  }

  /** Remove cached chat text, including corrupt-file backups, without touching live claim files. */
  clearQuoteCache(): void {
    this.deleteFile(QUOTE_CACHE_FILE)
    try {
      for (const name of fs.readdirSync(this.dir)) {
        if (!name.startsWith(`${QUOTE_CACHE_FILE}.corrupt-`)) continue
        try {
          fs.unlinkSync(path.join(this.dir, name))
        } catch {}
      }
    } catch {}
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
    if (!Object.prototype.hasOwnProperty.call(cache, key)) return null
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
   * Merge entries into quote-cache.json without losing concurrent updates from the CLI helper.
   * Writers coordinate via per-process claim files (Lamport bakery), re-read the cache inside the
   * critical section, then write atomically with a temp file + rename. Cache failures are
   * best-effort and never break message handling.
   */
  mergeQuoteCacheEntries(entries: QuoteCache): void {
    if (!entries || typeof entries !== 'object') return
    const incoming: Array<[string, QuoteCacheEntry]> = []
    for (const [id, entry] of Object.entries(entries)) {
      if (id && isQuoteCacheEntry(entry)) incoming.push([id, entry])
    }
    if (incoming.length === 0) return
    try {
      this.ensureDirs()
    } catch {}

    const claimsDir = this.filePath(QUOTE_CACHE_CLAIMS_DIR)
    withQuoteCacheClaim(claimsDir, () => {
      const fp = this.filePath(QUOTE_CACHE_FILE)
      const read = readQuoteCacheForMerge(fp)
      if (!read.ok) return null
      const merged: QuoteCache = Object.create(null) as QuoteCache
      for (const [id, entry] of Object.entries(read.cache)) {
        if (id && isQuoteCacheEntry(entry)) merged[id] = entry
      }
      for (const [id, entry] of incoming) merged[id] = entry
      const next = pruneQuoteCache(merged, Date.now())
      const tmp = `${fp}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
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
        return null
      }
    })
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
