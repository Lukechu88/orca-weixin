import type { OrcaBotInfo, RoutingMode } from './protocol'

export const DEFAULT_ENTRY_BOT_NAMES = ['WeChat-Bot', 'ClawBot'] as const

export const BOT_ALIASES: Record<string, string> = {
  claw: 'WeChat-Bot',
  clawbot: 'WeChat-Bot',
  wechat: 'WeChat-Bot',
  'wechat-bot': 'WeChat-Bot',
  ag: 'Antigravity',
  antigravity: 'Antigravity',
  gemini: 'Antigravity',
  codex: 'Codex',
  gpt: 'Codex',
  grok: 'Grok',
  claude: 'Claude'
}

export type ParsedRoute =
  | { kind: 'list_agents' }
  | { kind: 'switch_agent'; rawTarget: string }
  | { kind: 'route'; botName: string; explicit: boolean; cleanText: string }

export function maskUserId(userId: string | null | undefined): string | null {
  const raw = String(userId ?? '').trim()
  if (!raw) return null
  const atIdx = raw.indexOf('@')
  const local = atIdx > 0 ? raw.slice(0, atIdx) : raw
  const domain = atIdx > 0 ? raw.slice(atIdx) : ''
  if (local.length <= 6) {
    return `${local.slice(0, 2)}***${domain}`
  }
  return `${local.slice(0, 4)}***${local.slice(-3)}${domain}`
}

export function resolveEntryBotName(bots: readonly OrcaBotInfo[], configuredEntryBot?: string): string {
  if (configuredEntryBot?.trim()) {
    const exact = bots.find((b) => b.name.toLowerCase() === configuredEntryBot.trim().toLowerCase())
    if (exact) return exact.name
    if (bots.length === 0) return configuredEntryBot.trim()
  }
  for (const candidate of DEFAULT_ENTRY_BOT_NAMES) {
    const found = bots.find((b) => b.name.toLowerCase() === candidate.toLowerCase())
    if (found) return found.name
  }
  return bots[0]?.name ?? 'WeChat-Bot'
}

export function resolveBotName(inputName: string, bots: readonly OrcaBotInfo[]): string | null {
  const raw = String(inputName || '').trim()
  if (!raw) return null
  const lower = raw.toLowerCase()

  const direct = bots.find((b) => b.name.toLowerCase() === lower)
  if (direct) return direct.name

  const aliased = BOT_ALIASES[lower]
  if (aliased) {
    const foundAlias = bots.find((b) => b.name.toLowerCase() === aliased.toLowerCase())
    if (foundAlias) return foundAlias.name
    // Also match ClawBot if alias pointed to WeChat-Bot and user only has ClawBot
    if (aliased === 'WeChat-Bot') {
      const claw = bots.find((b) => b.name.toLowerCase() === 'clawbot')
      if (claw) return claw.name
    }
    return bots.length === 0 ? aliased : null
  }

  const byAgent = bots.filter((b) => String(b.agent || '').toLowerCase() === lower)
  if (byAgent.length === 1) return byAgent[0].name

  return null
}

export function resolveDefaultBotName(
  bots: readonly OrcaBotInfo[],
  configuredDefaultBot?: string,
  configuredEntryBot?: string
): string {
  if (configuredDefaultBot?.trim()) {
    const valid = resolveBotName(configuredDefaultBot, bots)
    if (valid) return valid
    if (bots.length === 0) return configuredDefaultBot.trim()
  }
  return resolveEntryBotName(bots, configuredEntryBot)
}

export function parseAgentRouting(
  rawText: string,
  bots: readonly OrcaBotInfo[],
  defaultBotName: string
): ParsedRoute {
  const trimmed = String(rawText || '').trim()

  if (/^\/(agents|bots|agent)\s*$/i.test(trimmed)) {
    return { kind: 'list_agents' }
  }

  const switchMatch = trimmed.match(/^\/(use|agent)\s+([A-Za-z0-9_\-\u4e00-\u9fa5]+)\s*$/i)
  if (switchMatch) {
    return { kind: 'switch_agent', rawTarget: switchMatch[2] }
  }

  const mentionMatch = trimmed.match(/^@([A-Za-z0-9_\-\u4e00-\u9fa5]+)(?:[\s:：,，]+([\s\S]*))?$/)
  if (mentionMatch) {
    const resolved = resolveBotName(mentionMatch[1], bots)
    if (resolved) {
      return {
        kind: 'route',
        botName: resolved,
        explicit: true,
        cleanText: (mentionMatch[2] ?? '').trim()
      }
    }
  }

  return {
    kind: 'route',
    botName: defaultBotName,
    explicit: false,
    cleanText: trimmed
  }
}

export function formatAgentsListReply(opts: {
  routingMode: RoutingMode
  entryBot: string
  defaultBot: string
  bots: readonly OrcaBotInfo[]
}): string {
  const { routingMode, entryBot, defaultBot, bots } = opts
  const listLines = bots.map(
    (b) => `- ${b.name} (${b.agent})${b.name === defaultBot ? ' [当前默认]' : ''}`
  )
  const modeLabel =
    routingMode === 'unified'
      ? `统一入口模式（入口：${entryBot}，当前默认回答：${defaultBot}）`
      : `直达各 Bot 子会话模式（当前默认回答：${defaultBot}）`
  return [
    `🤖 ${modeLabel}`,
    '',
    '本机可用 Orca Bot：',
    ...(listLines.length ? listLines : [`- ${defaultBot}`]),
    '',
    '用法：',
    '• 单条指定：@codex 问题 / @grok 问题 / @antigravity 问题 / @clawbot 问题',
    '• 切换默认：/use clawbot 或 /use codex 或 /use grok',
    ...(routingMode === 'direct' ? ['• 会话：/status 查看，/new 换新，/continue 续接'] : [])
  ].join('\n')
}

export function parseSessionCommand(text: string) {
  const match = /^\/(new|continue|status)(?:\s+([\s\S]*))?$/i.exec(text.trim())
  if (!match) return null
  return {
    name: match[1].toLowerCase() as 'new' | 'continue' | 'status',
    body: (match[2] ?? '').trim()
  }
}
