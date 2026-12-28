import { randomUUID } from 'node:crypto'
import type { SessionPolicy } from './protocol'
import type { StateStore } from './state'

interface Session {
  id?: string
  title: string
  count: number
  lastSent: number
}

interface History {
  current?: Session
  previous?: Session
  next?: 'new' | 'current' | 'previous'
}

export interface ChatRow {
  id: string
  title: string
  home?: boolean
  closed?: boolean
}

export interface SessionDispatch {
  chatArg: string
  subject?: string
  accepted: () => void
}

export function rotationReason(current: Pick<Session, 'count' | 'lastSent'>, policy: SessionPolicy, now: number) {
  if (policy.maxMessages && current.count >= policy.maxMessages) return '达到消息上限'
  if (policy.idleMinutes && now - current.lastSent >= policy.idleMinutes * 60000) return '超过空闲时间'
  if (policy.dailyResetHour >= 0) {
    const boundary = new Date(now)
    boundary.setHours(policy.dailyResetHour, 0, 0, 0)
    if (boundary.getTime() > now) boundary.setDate(boundary.getDate() - 1)
    if (current.lastSent < boundary.getTime()) return '已过每日换新时间'
  }
  return ''
}

// Never pick the most recently active thread: a delayed reply could move an old
// task to the top. A unique subject identifies a new chat until we learn its ID.
function resolve(session: Session | undefined, chats: ChatRow[]): Session | undefined {
  if (!session) return
  const matches = chats.filter(
    (c) => !c.closed && !c.home && (session.id ? c.id === session.id : c.title === session.title)
  )
  if (matches.length === 1) return { ...session, id: matches[0].id }
}

export function planSession(opts: {
  store: StateStore
  key: string
  bot: string
  policy: SessionPolicy
  command?: 'status' | 'new' | 'continue'
  hasContent: boolean
  chats: ChatRow[]
  now: number
}): SessionDispatch | { reply: string } {
  const { store, key, bot, policy, command, now, chats } = opts
  const all = store.readJson<Record<string, History>>('sessions.json', {}) ?? {}
  const history = all[key] ?? {}
  const save = (entry: History) => store.writeJsonSecure('sessions.json', { ...all, [key]: entry })
  if (command && command !== 'status' && !policy.allowManualReset) {
    return { reply: `${bot} 已关闭手动切换会话，请在插件面板中开启。` }
  }
  if (command === 'new' && !opts.hasContent) {
    save({ ...history, next: 'new' })
    return { reply: `${bot} 的下一条消息将开启新会话。旧任务不受影响。` }
  }

  const pending = policy.allowManualReset ? history.next : undefined
  const current = resolve(history.current, chats)
  const previous = resolve(history.previous, chats)
  const sessions = { current, previous }
  const reason = current ? rotationReason(current, policy, now) : '没有可用的当前会话'
  let choice = pending
  if (command === 'new') choice = 'new'
  if (command === 'continue' && (!pending || pending === 'new')) {
    // Cancel an impending reset; otherwise go back one delivered conversation.
    const keepCurrent = pending === 'new' || (current && reason !== '') || !history.previous
    choice = keepCurrent ? 'current' : 'previous'
  }
  if (command === 'status') {
    let next = reason ? `换新（${reason}）` : '沿用当前会话'
    if (pending === 'new') next = '手动换新'
    else if (pending) {
      const target = sessions[pending]
      next = target ? `续接「${target.title}」` : '指定会话不可用，无法续接'
    }
    const idle = policy.idleMinutes ? `${policy.idleMinutes} 分钟` : '关'
    const daily = policy.dailyResetHour < 0 ? '关' : `${policy.dailyResetHour}:00（本地）`
    return {
      reply: [
        `${bot} · 直达模式`,
        current ? `${current.title} · 已发送 ${current.count} 条` : '暂无开放的当前会话',
        `下一条：${next}`,
        `空闲：${idle} · 上限：${policy.maxMessages || '关'} · 每日：${daily}`,
        policy.allowManualReset ? '/new 换新 · /continue 续接' : '手动切换已关闭'
      ].join('\n')
    }
  }

  let target = choice === 'new' || reason ? undefined : current
  if (choice && choice !== 'new') {
    target = sessions[choice]
    if (!target) {
      if (pending === choice) save({ ...history, next: undefined })
      return { reply: `${bot} 没有可续接的开放会话，未转发消息。` }
    }
    if (!opts.hasContent) {
      // Pin the selected ID but keep the order until the send is acknowledged.
      save({ ...history, [choice]: target, next: choice })
      return { reply: `${bot} 的下一条消息将续接「${target.title}」。` }
    }
  }

  const title = target?.title ??
    `微信 ClawBot · ${randomUUID().slice(0, 8)} · ${new Date(now).toLocaleString('zh-CN', { hour12: false })}`
  const prior = target === current ? previous : current
  const count = !choice && target ? target.count + 1 : 1
  return {
    chatArg: target?.id ?? 'new',
    subject: target ? undefined : title,
    // A failed send must neither consume a queued command nor advance the cap.
    accepted() {
      save({
        current: { title, id: target?.id, count, lastSent: now },
        previous: prior
      })
    }
  }
}
