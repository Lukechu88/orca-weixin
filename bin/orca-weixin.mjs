#!/usr/bin/env node
/**
 * Standalone CLI helper for orca-weixin (zero third-party dependencies).
 * Lets Orca bots send text, images, videos, and files directly back to WeChat
 * using the shared ~/.orca-weixin/ state directory.
 *
 * Usage:
 *   node bin/orca-weixin.mjs send --text-file /tmp/reply.txt [--file /path/to/img.png] [--to <userId>] [--req <reqId>]
 *   node bin/orca-weixin.mjs send --text "Hello from Orca" [--file /path/to/doc.pdf]
 *   node bin/orca-weixin.mjs status
 *   node bin/orca-weixin.mjs logout
 */
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DEFAULT_BASE_URL = "https://ilinkai.weixin.qq.com";
const DEFAULT_CDN_BASE_URL = "https://novac2c.cdn.weixin.qq.com/c2c";
const CHANNEL_VERSION = "2.4.10";
const ILINK_APP_ID = "bot";
const ILINK_APP_CLIENT_VERSION = ((2 & 0xff) << 16) | ((4 & 0xff) << 8) | (10 & 0xff);
const DEFAULT_BOT_AGENT = "OpenClaw";

const STATE_DIR = process.env.ORCA_WEIXIN_STATE_DIR?.trim()
  ? path.resolve(process.env.ORCA_WEIXIN_STATE_DIR.trim())
  : path.join(os.homedir(), ".orca-weixin");

const ACCOUNT_FILE = path.join(STATE_DIR, "account.json");
const CONFIG_FILE = path.join(STATE_DIR, "config.json");
const SYNC_BUF_FILE = path.join(STATE_DIR, "sync-buf.json");
const CONTEXT_TOKENS_FILE = path.join(STATE_DIR, "context-tokens.json");
const TYPING_TICKETS_FILE = path.join(STATE_DIR, "typing-tickets.json");
const DELIVERED_REQS_FILE = path.join(STATE_DIR, "delivered-reqs.json");
const PENDING_REQS_FILE = path.join(STATE_DIR, "pending-reqs.json");
const ACTIVITY_FILE = path.join(STATE_DIR, "activity.json");
const QUOTE_CACHE_FILE = path.join(STATE_DIR, "quote-cache.json");
const QUOTE_CACHE_CLAIMS_DIR = path.join(STATE_DIR, "quote-cache.claims");
const QUOTE_CACHE_MAX_ENTRIES = 2000;
const QUOTE_CACHE_MAX_TEXT_CHARS = 16_000;
const QUOTE_CACHE_MAX_TOTAL_CHARS = 2_000_000;
const QUOTE_CACHE_TTL_MS = 30 * 24 * 3600_000;
const QUOTE_CACHE_WAIT_TIMEOUT_MS = 1_000;
const QUOTE_CACHE_CLEAR_WAIT_TIMEOUT_MS = 3_000;
const QUOTE_CACHE_POLL_MS = 10;
const QUOTE_CACHE_CLAIM_GRACE_MS = 2_000;
const QUOTE_CACHE_CLAIM_MAX_AGE_MS = 10 * 60_000;
const quoteCacheWaitBuf = new Int32Array(new SharedArrayBuffer(4));
const orphanedQuoteCacheClaims = new Set();

const UploadMediaType = { IMAGE: 1, VIDEO: 2, FILE: 3 };
const MessageType = { BOT: 2 };
const MessageItemType = { TEXT: 1, IMAGE: 2, FILE: 4, VIDEO: 5 };
const MessageState = { FINISH: 2 };
const TypingStatus = { CANCEL: 2 };

const LOSSLESS_ID_FIELDS = new Set(["message_id", "msg_id", "svr_id"]);

function parseWeixinApiJson(rawText) {
  let output = "";
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }
    const stringStart = index;
    index++;
    let escaped = false;
    while (index < rawText.length) {
      const ch = rawText[index++];
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') break;
    }
    const stringToken = rawText.slice(stringStart, index);
    output += stringToken;

    let cursor = index;
    while (/\s/.test(rawText[cursor] ?? "")) cursor++;
    if (rawText[cursor] !== ":") continue;

    let key;
    try {
      key = JSON.parse(stringToken);
    } catch {
      continue;
    }
    if (typeof key !== "string" || !LOSSLESS_ID_FIELDS.has(key)) continue;

    output += rawText.slice(index, cursor + 1);
    cursor++;
    while (/\s/.test(rawText[cursor] ?? "")) output += rawText[cursor++];
    const numberStart = cursor;
    if (rawText[cursor] === "-") cursor++;
    while (/\d/.test(rawText[cursor] ?? "")) cursor++;
    if (cursor > numberStart && !(cursor === numberStart + 1 && rawText[numberStart] === "-")) {
      output += `"${rawText.slice(numberStart, cursor)}"`;
      index = cursor;
    } else {
      index = numberStart;
    }
  }
  return JSON.parse(output);
}

function readJson(filePath, fallback = null) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, "utf-8"));
  } catch {
    return fallback;
  }
}

function writeJsonSecure(filePath, data) {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: "utf-8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {}
}

function sleepSync(ms) {
  try {
    Atomics.wait(quoteCacheWaitBuf, 0, 0, ms);
  } catch {}
}

function quoteCacheBindingId(account) {
  if (!account || typeof account.accountId !== "string" || !account.accountId) return "";
  return JSON.stringify([account.accountId, account.savedAt || ""]);
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== "ESRCH";
  }
}

function removeQuoteCacheClaim(filePath) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.unlinkSync(filePath);
      orphanedQuoteCacheClaims.delete(filePath);
      return true;
    } catch (err) {
      if (err?.code === "ENOENT") {
        orphanedQuoteCacheClaims.delete(filePath);
        return true;
      }
      sleepSync(2);
    }
  }
  orphanedQuoteCacheClaims.add(filePath);
  return false;
}

function retryOrphanedQuoteCacheClaims() {
  for (const filePath of [...orphanedQuoteCacheClaims]) {
    try {
      fs.unlinkSync(filePath);
      orphanedQuoteCacheClaims.delete(filePath);
    } catch (err) {
      if (err?.code === "ENOENT") orphanedQuoteCacheClaims.delete(filePath);
    }
  }
}

function readAccountBindingForMerge() {
  let rawText;
  try {
    rawText = fs.readFileSync(ACCOUNT_FILE, "utf-8");
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, bindingId: "" };
    return { ok: false, bindingId: "" };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, bindingId: "" };
    }
    const accountId = typeof parsed.accountId === "string" ? parsed.accountId : "";
    const savedAt = typeof parsed.savedAt === "string" ? parsed.savedAt : "";
    return { ok: true, bindingId: quoteCacheBindingId({ accountId, savedAt }) };
  } catch {
    return { ok: false, bindingId: "" };
  }
}

function isQuoteCacheEntry(value) {
  if (!value || typeof value !== "object") return false;
  if (value.role !== "in" && value.role !== "out") return false;
  if (typeof value.text !== "string" || value.text.length > QUOTE_CACHE_MAX_TEXT_CHARS) return false;
  if (typeof value.ts !== "number" || !Number.isFinite(value.ts)) return false;
  if (
    value.mediaKind !== undefined &&
    value.mediaKind !== "image" &&
    value.mediaKind !== "file" &&
    value.mediaKind !== "video" &&
    value.mediaKind !== "voice"
  ) {
    return false;
  }
  if (value.fileName !== undefined && typeof value.fileName !== "string") return false;
  if (value.bindingId !== undefined && typeof value.bindingId !== "string") return false;
  return true;
}

function pruneQuoteCache(cache, now) {
  const kept = [];
  for (const [id, entry] of Object.entries(cache)) {
    if (!id || !isQuoteCacheEntry(entry)) continue;
    if (now - entry.ts > QUOTE_CACHE_TTL_MS) continue;
    kept.push([id, entry]);
  }
  kept.sort((a, b) => b[1].ts - a[1].ts);
  const out = Object.create(null);
  let count = 0;
  let totalChars = 0;
  for (const [id, entry] of kept) {
    if (count >= QUOTE_CACHE_MAX_ENTRIES) break;
    if (totalChars + entry.text.length > QUOTE_CACHE_MAX_TOTAL_CHARS) break;
    out[id] = entry;
    count += 1;
    totalChars += entry.text.length;
  }
  return out;
}

function writeQuoteCacheClaim(claimsDir, claim) {
  const finalPath = path.join(claimsDir, `claim-${claim.id}.json`);
  const tmpPath = path.join(
    claimsDir,
    `.claim-${claim.id}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
  );
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(claim), { encoding: "utf-8", mode: 0o600 });
    let renamed = false;
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        fs.renameSync(tmpPath, finalPath);
        renamed = true;
        break;
      } catch {
        sleepSync(2);
      }
    }
    if (!renamed) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
      return null;
    }
    return finalPath;
  } catch {
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
    return null;
  }
}

function readLiveQuoteCacheClaims(claimsDir) {
  let names;
  try {
    names = fs.readdirSync(claimsDir);
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, claims: [] };
    return { ok: false, claims: [] };
  }
  const live = [];
  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith("claim-") || !name.endsWith(".json")) continue;
    const filePath = path.join(claimsDir, name);
    let raw;
    let mtimeMs;
    try {
      raw = fs.readFileSync(filePath, "utf-8");
      mtimeMs = fs.statSync(filePath).mtimeMs;
    } catch (err) {
      if (err?.code === "ENOENT") continue;
      return { ok: false, claims: [] };
    }
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const c = parsed && typeof parsed === "object" ? parsed : null;
    const valid =
      Boolean(c) &&
      typeof c?.id === "string" &&
      c.id.length > 0 &&
      typeof c?.pid === "number" &&
      Number.isInteger(c.pid) &&
      c.pid > 0 &&
      typeof c?.choosing === "boolean" &&
      typeof c?.number === "number" &&
      Number.isFinite(c.number) &&
      c.number >= 0 &&
      typeof c?.ts === "number" &&
      Number.isFinite(c.ts);
    if (!valid) {
      if (now - mtimeMs > QUOTE_CACHE_CLAIM_GRACE_MS) removeQuoteCacheClaim(filePath);
      continue;
    }
    if (now - c.ts > QUOTE_CACHE_CLAIM_MAX_AGE_MS) {
      removeQuoteCacheClaim(filePath);
      continue;
    }
    if (!isProcessAlive(c.pid)) {
      removeQuoteCacheClaim(filePath);
      continue;
    }
    live.push({ path: filePath, claim: c });
  }
  return { ok: true, claims: live };
}

// Keep this claim protocol in sync with src/state.ts (Lamport bakery over per-process
// claim files; dead-process claims are recovered by PID liveness, never by stealing a live lock).
function withQuoteCacheClaim(claimsDir, fn, timeoutMs = QUOTE_CACHE_WAIT_TIMEOUT_MS) {
  let claimPath = null;
  const id = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
  const base = { id, pid: process.pid, ts: Date.now() };
  try {
    retryOrphanedQuoteCacheClaims();
    fs.mkdirSync(claimsDir, { recursive: true, mode: 0o700 });
    claimPath = writeQuoteCacheClaim(claimsDir, { ...base, choosing: true, number: 0 });
    if (!claimPath) return null;
    const deadline = Date.now() + timeoutMs;
    const electionScan = readLiveQuoteCacheClaims(claimsDir);
    if (!electionScan.ok) return null;
    let maxNumber = 0;
    for (const entry of electionScan.claims) {
      if (entry.claim.id === id) continue;
      if (entry.claim.number > maxNumber) maxNumber = entry.claim.number;
    }
    const myNumber = maxNumber + 1;
    if (!writeQuoteCacheClaim(claimsDir, { ...base, choosing: false, number: myNumber })) {
      return null;
    }
    while (true) {
      const scan = readLiveQuoteCacheClaims(claimsDir);
      if (!scan.ok) return null;
      let blocked = false;
      for (const entry of scan.claims) {
        if (entry.claim.id === id) continue;
        if (entry.claim.choosing) {
          blocked = true;
          break;
        }
        if (
          entry.claim.number > 0 &&
          (entry.claim.number < myNumber ||
            (entry.claim.number === myNumber && entry.claim.id < id))
        ) {
          blocked = true;
          break;
        }
      }
      if (!blocked) break;
      if (Date.now() >= deadline) return null;
      sleepSync(QUOTE_CACHE_POLL_MS);
    }
    return fn();
  } catch {
    return null;
  } finally {
    if (claimPath) removeQuoteCacheClaim(claimPath);
  }
}

function readQuoteCacheForMerge(filePath) {
  let rawText;
  try {
    rawText = fs.readFileSync(filePath, "utf-8");
  } catch (err) {
    if (err?.code === "ENOENT") return { ok: true, cache: Object.create(null) };
    return { ok: false, cache: Object.create(null) };
  }
  try {
    const parsed = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("invalid quote cache shape");
    }
    return { ok: true, cache: parsed };
  } catch {
    try {
      fs.renameSync(
        filePath,
        `${filePath}.corrupt-${Date.now()}-${process.pid}-${crypto.randomBytes(3).toString("hex")}`,
      );
      return { ok: true, cache: Object.create(null) };
    } catch {
      return { ok: false, cache: Object.create(null) };
    }
  }
}

function mergeQuoteCacheEntries(entries, expectedBindingId) {
  if (!entries || typeof entries !== "object") return;
  if (!expectedBindingId) return;
  const incoming = [];
  for (const [id, entry] of Object.entries(entries)) {
    if (!id || !isQuoteCacheEntry(entry)) continue;
    if (entry.bindingId && entry.bindingId !== expectedBindingId) continue;
    incoming.push([id, { ...entry, bindingId: expectedBindingId }]);
  }
  if (incoming.length === 0) return;
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  } catch {}
  withQuoteCacheClaim(QUOTE_CACHE_CLAIMS_DIR, () => {
    const account = readAccountBindingForMerge();
    if (!account.ok || account.bindingId !== expectedBindingId) return null;
    const read = readQuoteCacheForMerge(QUOTE_CACHE_FILE);
    if (!read.ok) return null;
    const merged = Object.create(null);
    for (const [id, entry] of Object.entries(read.cache)) {
      if (!id || !isQuoteCacheEntry(entry)) continue;
      if (entry.bindingId && entry.bindingId !== expectedBindingId) continue;
      merged[id] = entry;
    }
    for (const [id, entry] of incoming) merged[id] = entry;
    const next = pruneQuoteCache(merged, Date.now());
    try {
      for (const name of fs.readdirSync(STATE_DIR)) {
        if (!name.startsWith(`${path.basename(QUOTE_CACHE_FILE)}.tmp-`)) continue;
        try {
          fs.unlinkSync(path.join(STATE_DIR, name));
        } catch {}
      }
    } catch {}
    const tmp = `${QUOTE_CACHE_FILE}.tmp-${process.pid}-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(next), { encoding: "utf-8", mode: 0o600 });
      fs.renameSync(tmp, QUOTE_CACHE_FILE);
      try {
        fs.chmodSync(QUOTE_CACHE_FILE, 0o600);
      } catch {}
      return true;
    } catch {
      try {
        fs.unlinkSync(tmp);
      } catch {}
      return null;
    }
  });
}

function cacheSingleQuoteEntry(id, entry, bindingId) {
  const key = typeof id === "string" ? id.trim() : String(id ?? "").trim();
  if (!key || !bindingId) return;
  const batch = Object.create(null);
  batch[key] = entry;
  mergeQuoteCacheEntries(batch, bindingId);
}

function classifyMediaKind(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"].includes(ext)) return "image";
  if ([".mp4", ".mov", ".m4v"].includes(ext)) return "video";
  return "file";
}

function buildBaseInfo() {
  return { channel_version: CHANNEL_VERSION, bot_agent: DEFAULT_BOT_AGENT };
}

function buildPostHeaders(token) {
  const uint32 = crypto.randomBytes(4).readUInt32BE(0);
  const headers = {
    "Content-Type": "application/json",
    AuthorizationType: "ilink_bot_token",
    "X-WECHAT-UIN": Buffer.from(String(uint32), "utf-8").toString("base64"),
    "iLink-App-Id": ILINK_APP_ID,
    "iLink-App-ClientVersion": String(ILINK_APP_CLIENT_VERSION),
  };
  if (token?.trim()) headers.Authorization = `Bearer ${token.trim()}`;
  return headers;
}

async function apiPost(baseUrl, endpoint, body, token) {
  const base = baseUrl.endsWith("/") ? baseUrl : `${baseUrl}/`;
  const url = new URL(endpoint, base);
  const res = await fetch(url.toString(), {
    method: "POST",
    headers: buildPostHeaders(token),
    body: JSON.stringify(body),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`POST ${endpoint} HTTP ${res.status}: ${raw}`);
  return raw;
}

function splitLongText(text, maxChars = 3600) {
  if (text.length <= maxChars) return [text];
  const chunks = [];
  let rest = text;
  while (rest.length > maxChars) {
    let idx = rest.lastIndexOf("\n\n", maxChars);
    if (idx < maxChars * 0.4) idx = rest.lastIndexOf("\n", maxChars);
    if (idx < maxChars * 0.4) idx = maxChars;
    chunks.push(rest.slice(0, idx).trimEnd());
    rest = rest.slice(idx).trimStart();
  }
  if (rest) chunks.push(rest);
  return chunks;
}

async function sendItem(baseUrl, token, to, item, contextToken) {
  const clientId = `orca-weixin-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
  const raw = await apiPost(
    baseUrl,
    "ilink/bot/sendmessage",
    {
      msg: {
        from_user_id: "",
        to_user_id: to,
        client_id: clientId,
        message_type: MessageType.BOT,
        message_state: MessageState.FINISH,
        item_list: [item],
        context_token: contextToken || undefined,
      },
      base_info: buildBaseInfo(),
    },
    token,
  );
  const resp = parseWeixinApiJson(raw);
  if (resp.ret && resp.ret !== 0) {
    throw new Error(`sendMessage ret=${resp.ret} errmsg=${resp.errmsg ?? "(none)"}`);
  }
  return { clientId, serverMessageId: resp.message_id };
}

async function sendMedia(baseUrl, cdnBaseUrl, token, to, filePath, contextToken) {
  const plaintext = await fsp.readFile(filePath);
  const rawsize = plaintext.length;
  const rawfilemd5 = crypto.createHash("md5").update(plaintext).digest("hex");
  const filesize = Math.ceil((rawsize + 1) / 16) * 16;
  const filekey = crypto.randomBytes(16).toString("hex");
  const aeskey = crypto.randomBytes(16);
  const aeskeyHex = aeskey.toString("hex");

  const mediaKind = classifyMediaKind(filePath);
  const mediaType =
    mediaKind === "image"
      ? UploadMediaType.IMAGE
      : mediaKind === "video"
        ? UploadMediaType.VIDEO
        : UploadMediaType.FILE;

  const uploadResp = JSON.parse(
    await apiPost(
      baseUrl,
      "ilink/bot/getuploadurl",
      {
        filekey,
        media_type: mediaType,
        to_user_id: to,
        rawsize,
        rawfilemd5,
        filesize,
        no_need_thumb: true,
        aeskey: aeskeyHex,
        base_info: buildBaseInfo(),
      },
      token,
    ),
  );

  const cdnUrl = uploadResp.upload_full_url?.trim()
    ? uploadResp.upload_full_url.trim()
    : uploadResp.upload_param
      ? `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadResp.upload_param)}&filekey=${encodeURIComponent(filekey)}`
      : null;
  if (!cdnUrl) throw new Error(`getUploadUrl returned no URL: ${JSON.stringify(uploadResp)}`);

  const cipher = crypto.createCipheriv("aes-128-ecb", aeskey, null);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);

  const cdnRes = await fetch(cdnUrl, {
    method: "POST",
    headers: { "Content-Type": "application/octet-stream" },
    body: new Uint8Array(ciphertext),
  });
  if (!cdnRes.ok) throw new Error(`CDN upload HTTP ${cdnRes.status}`);
  const downloadParam = cdnRes.headers.get("x-encrypted-param");
  if (!downloadParam) throw new Error("CDN upload response missing x-encrypted-param");

  const mediaRef = {
    encrypt_query_param: downloadParam,
    aes_key: Buffer.from(aeskeyHex, "utf-8").toString("base64"),
    encrypt_type: 1,
  };

  let item;
  if (mediaType === UploadMediaType.IMAGE) {
    item = { type: MessageItemType.IMAGE, image_item: { media: mediaRef, mid_size: filesize } };
  } else if (mediaType === UploadMediaType.VIDEO) {
    item = { type: MessageItemType.VIDEO, video_item: { media: mediaRef, video_size: filesize } };
  } else {
    item = {
      type: MessageItemType.FILE,
      file_item: { media: mediaRef, file_name: path.basename(filePath), len: String(rawsize) },
    };
  }
  return sendItem(baseUrl, token, to, item, contextToken);
}

function appendActivity(entry) {
  const list = readJson(ACTIVITY_FILE, []);
  const item = {
    id: `act-${Date.now()}-${Math.random().toString(16).slice(2, 7)}`,
    ...entry,
  };
  writeJsonSecure(ACTIVITY_FILE, [item, ...(Array.isArray(list) ? list : [])].slice(0, 50));
}

async function cmdSend(args) {
  const account = readJson(ACCOUNT_FILE, null);
  if (!account?.botToken) {
    throw new Error(`WeChat ClawBot not logged in (missing ${ACCOUNT_FILE}). Open the WeChat ClawBot panel in Orca to scan QR first.`);
  }

  let to = "";
  let text = "";
  let textFile = "";
  let reqId = "";
  let botLabel = "CLI";
  const files = [];

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--to") to = args[++i] || "";
    else if (a === "--text") text = args[++i] || "";
    else if (a === "--text-file") textFile = args[++i] || "";
    else if (a === "--req") reqId = args[++i] || "";
    else if (a === "--bot") botLabel = args[++i] || "CLI";
    else if (a === "--file") files.push(args[++i] || "");
  }

  if (textFile) text = fs.readFileSync(textFile, "utf-8");

  const contextTokens = readJson(CONTEXT_TOKENS_FILE, {});
  if (!to) to = account.ownerUserId || Object.keys(contextTokens)[0] || "";
  if (!to) throw new Error("Recipient --to missing and no ownerUserId stored yet.");

  if (reqId) {
    const delivered = readJson(DELIVERED_REQS_FILE, {});
    delivered[reqId] = Date.now();
    writeJsonSecure(DELIVERED_REQS_FILE, delivered);
    const pending = readJson(PENDING_REQS_FILE, {});
    if (pending && reqId in pending) {
      delete pending[reqId];
      writeJsonSecure(PENDING_REQS_FILE, pending);
    }
  }

  const baseUrl = account.baseUrl || DEFAULT_BASE_URL;
  const cdnBaseUrl = account.cdnBaseUrl || DEFAULT_CDN_BASE_URL;
  const contextToken = contextTokens[to];
  const bindingId = quoteCacheBindingId(account);

  if (text.trim()) {
    for (const chunk of splitLongText(text.trim())) {
      if (!chunk) continue;
      const sent = await sendItem(
        baseUrl,
        account.botToken,
        to,
        { type: MessageItemType.TEXT, text_item: { text: chunk } },
        contextToken,
      );
      if (sent?.serverMessageId) {
        cacheSingleQuoteEntry(
          sent.serverMessageId,
          {
            role: "out",
            text: chunk,
            ts: Date.now(),
          },
          bindingId,
        );
      }
    }
  }

  for (const fp of files) {
    if (!fp) continue;
    const sent = await sendMedia(baseUrl, cdnBaseUrl, account.botToken, to, fp, contextToken);
    if (sent?.serverMessageId) {
      cacheSingleQuoteEntry(
        sent.serverMessageId,
        {
          role: "out",
          text: "",
          ts: Date.now(),
          mediaKind: classifyMediaKind(fp),
          fileName: path.basename(fp),
        },
        bindingId,
      );
    }
  }

  const typingTickets = readJson(TYPING_TICKETS_FILE, {});
  if (typingTickets[to]) {
    await apiPost(
      baseUrl,
      "ilink/bot/sendtyping",
      {
        ilink_user_id: to,
        typing_ticket: typingTickets[to],
        status: TypingStatus.CANCEL,
        base_info: buildBaseInfo(),
      },
      account.botToken,
    ).catch(() => {});
  }

  appendActivity({
    timestamp: Date.now(),
    direction: "outbound",
    botName: botLabel,
    snippet: (text.trim() || `[发送 ${files.length} 个文件]`).slice(0, 80),
    status: "ok",
  });

  console.log(`OK sent to ${to} (text=${Boolean(text.trim())}, files=${files.length})`);
}

function readActivePendingReqs() {
  const raw = readJson(PENDING_REQS_FILE, {});
  const delivered = readJson(DELIVERED_REQS_FILE, {});
  const cutoff = Date.now() - 24 * 3600_000;
  if (!raw || typeof raw !== "object") return [];
  return Object.entries(raw)
    .filter(([reqId, meta]) => {
      if (!reqId || !meta || typeof meta !== "object") return false;
      if (delivered?.[reqId]) return false;
      if (typeof meta.createdAt === "number" && meta.createdAt < cutoff) return false;
      return true;
    })
    .map(([requestId, meta]) => ({
      requestId,
      botName: String(meta.botName || ""),
      explicit: Boolean(meta.explicit),
      fromUserId: String(meta.fromUserId || ""),
      createdAt: typeof meta.createdAt === "number" ? meta.createdAt : 0,
    }))
    .sort((a, b) => a.createdAt - b.createdAt);
}

function cmdStatus() {
  const account = readJson(ACCOUNT_FILE, null);
  const config = readJson(CONFIG_FILE, {});
  const syncBuf = readJson(SYNC_BUF_FILE, {});
  const pending = readActivePendingReqs();
  console.log(
    JSON.stringify(
      {
        stateDir: STATE_DIR,
        bound: Boolean(account?.botToken),
        accountId: account?.accountId || null,
        ownerUserId: account?.ownerUserId || null,
        baseUrl: account?.baseUrl || DEFAULT_BASE_URL,
        savedAt: account?.savedAt || null,
        syncBufPresent: Boolean(syncBuf?.get_updates_buf),
        pendingCount: pending.length,
        pendingReqsFile: PENDING_REQS_FILE,
        config,
      },
      null,
      2,
    ),
  );
}

function cmdPending() {
  const syncBuf = readJson(SYNC_BUF_FILE, {});
  const pending = readActivePendingReqs();
  console.log(
    JSON.stringify(
      {
        stateDir: STATE_DIR,
        pendingReqsFile: PENDING_REQS_FILE,
        syncBufPresent: Boolean(syncBuf?.get_updates_buf),
        count: pending.length,
        pending,
      },
      null,
      2,
    ),
  );
}

function deleteQuoteCacheFilesNow() {
  try {
    fs.unlinkSync(QUOTE_CACHE_FILE);
  } catch {}
  try {
    const base = path.basename(QUOTE_CACHE_FILE);
    for (const name of fs.readdirSync(STATE_DIR)) {
      if (!name.startsWith(`${base}.corrupt-`) && !name.startsWith(`${base}.tmp-`)) continue;
      try {
        fs.unlinkSync(path.join(STATE_DIR, name));
      } catch {}
    }
  } catch {}
}

function clearQuoteCacheFiles() {
  const claimed = withQuoteCacheClaim(
    QUOTE_CACHE_CLAIMS_DIR,
    () => {
      deleteQuoteCacheFilesNow();
      return true;
    },
    QUOTE_CACHE_CLEAR_WAIT_TIMEOUT_MS,
  );
  if (claimed === null) deleteQuoteCacheFilesNow();
}

function cmdLogout() {
  for (const f of [
    ACCOUNT_FILE,
    SYNC_BUF_FILE,
    CONTEXT_TOKENS_FILE,
    TYPING_TICKETS_FILE,
    PENDING_REQS_FILE,
  ]) {
    try {
      fs.unlinkSync(f);
    } catch {}
  }
  clearQuoteCacheFiles();
  console.log(`Cleared local WeChat ClawBot credentials in ${STATE_DIR}.`);
}

function printHelp() {
  console.log(`orca-weixin CLI helper (state dir: ${STATE_DIR})

Usage:
  node bin/orca-weixin.mjs send --text-file <file> [--file <attachment>]... [--to <userId>] [--req <reqId>]
  node bin/orca-weixin.mjs send --text "<message>" [--file <attachment>]...
  node bin/orca-weixin.mjs status
  node bin/orca-weixin.mjs pending
  node bin/orca-weixin.mjs logout
`);
}

async function main() {
  const [sub, ...rest] = process.argv.slice(2);
  if (sub === "send") {
    await cmdSend(rest);
  } else if (sub === "status") {
    cmdStatus();
  } else if (sub === "pending") {
    cmdPending();
  } else if (sub === "logout") {
    cmdLogout();
  } else {
    printHelp();
  }
}

main().catch((err) => {
  console.error(`[orca-weixin] error: ${err?.message || String(err)}`);
  process.exit(1);
});
