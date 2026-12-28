import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  Card,
  Code,
  Collapsible,
  EmptyState,
  files,
  Heading,
  IconButton,
  Image,
  Input,
  KeyValue,
  List,
  ListItem,
  plugin,
  RadioGroup,
  read,
  RelativeTime,
  Row,
  Select,
  Separator,
  set,
  Spinner,
  Stack,
  Switch,
  Text,
  type IconName,
  type PanelContext,
  type Tone
} from 'orca'
import type { ActivityEntry, ConnectionState, RoutingMode, WeixinSnapshot } from './protocol'

const snapshotAtom = atom<WeixinSnapshot | null>(null)
const busyActionAtom = atom<string | null>(null)
const panelErrorAtom = atom<string | null>(null)
const verifyCodeAtom = atom('verifyCode', '')
const confirmLogoutAtom = atom('confirmLogout', false)

async function runAction(
  actionName: string,
  fn: () => Promise<WeixinSnapshot>
): Promise<void> {
  set(busyActionAtom, actionName)
  set(panelErrorAtom, null)
  try {
    const next = await fn()
    set(snapshotAtom, next)
  } catch (err) {
    set(panelErrorAtom, err instanceof Error ? err.message : String(err))
  } finally {
    set(busyActionAtom, null)
  }
}

function statusBadgeMeta(state: ConnectionState): { label: string; tone: Tone } {
  switch (state) {
    case 'connected':
      return { label: '已连接 · 监听中', tone: 'success' }
    case 'stopped':
      return { label: '已绑定 · 已停止', tone: 'warning' }
    case 'qr_waiting':
      return { label: '等待扫码确认', tone: 'accent' }
    case 'qr_scanned':
      return { label: '已扫码 · 请确认', tone: 'accent' }
    case 'qr_verify_code':
      return { label: '需要配对验证码', tone: 'warning' }
    case 'token_expired':
      return { label: '登录已过期', tone: 'danger' }
    case 'error':
      return { label: '连接异常', tone: 'danger' }
    case 'unbound':
    default:
      return { label: '未绑定微信', tone: 'neutral' }
  }
}

function qrStepTone(status: WeixinSnapshot['qr']['status']): Tone {
  if (status === 'scaned' || status === 'scaned_but_redirect') return 'success'
  if (status === 'need_verifycode' || status === 'expired') return 'warning'
  if (status === 'error') return 'danger'
  return 'accent'
}

function qrStepTitle(status: WeixinSnapshot['qr']['status']): string {
  switch (status) {
    case 'scaned':
    case 'scaned_but_redirect':
      return '已扫码，请在手机点确认'
    case 'need_verifycode':
      return '请输入微信配对验证码'
    case 'confirmed':
      return '已连接'
    case 'expired':
      return '二维码已过期'
    case 'error':
      return '登录异常'
    case 'wait':
    default:
      return '等待微信扫码'
  }
}

function activityIcon(dir: ActivityEntry['direction']): IconName {
  if (dir === 'inbound') return 'download'
  if (dir === 'outbound') return 'upload'
  return 'activity'
}

function activityDirectionLabel(dir: ActivityEntry['direction']): string {
  if (dir === 'inbound') return '微信 → Orca'
  if (dir === 'outbound') return 'Orca → 微信'
  return '系统'
}

function activityStatusBadge(status: ActivityEntry['status']): { label: string; tone: Tone } {
  if (status === 'error') return { label: '失败', tone: 'danger' }
  if (status === 'pending') return { label: '进行中', tone: 'accent' }
  return { label: '成功', tone: 'success' }
}

function buildBotOptions(snap: WeixinSnapshot, current: string): { value: string; label: string }[] {
  const seen = new Set<string>()
  const options: { value: string; label: string }[] = []
  for (const bot of snap.bots) {
    if (seen.has(bot.name)) continue
    seen.add(bot.name)
    options.push({ value: bot.name, label: `${bot.name} (${bot.agent})` })
  }
  if (current && !seen.has(current)) {
    options.unshift({ value: current, label: current })
  }
  if (options.length === 0) {
    options.push({ value: 'WeChat-Bot', label: 'WeChat-Bot' })
  }
  return options
}

function sessionLimitOptions(values: number[], current: number, unit: string) {
  return [...new Set([0, ...values, current])]
    .sort((a, b) => a - b)
    .map((value) => ({
      value: String(value),
      label: value === 0 ? '关闭' : `${value} ${unit}`
    }))
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(
    plugin.on('weixin.state', (next) => {
      set(snapshotAtom, next)
      if (!next.qr.needsVerifyCode) {
        set(verifyCodeAtom, '')
      }
      if (!next.bound) {
        set(confirmLogoutAtom, false)
      }
    })
  )
  void plugin
    .request('weixin.snapshot')
    .then((snap) => set(snapshotAtom, snap))
    .catch((err) => set(panelErrorAtom, err instanceof Error ? err.message : String(err)))
}

export default function Panel() {
  const snap = read(snapshotAtom)
  const busy = read(busyActionAtom)
  const panelError = read(panelErrorAtom)
  const verifyCode = read(verifyCodeAtom)
  const confirmingLogout = read(confirmLogoutAtom)

  if (!snap) {
    return (
      <Stack gap="md">
        <Row justify="between" align="center">
          <Heading level={2}>WeChat ClawBot</Heading>
          <Badge tone="neutral">加载中</Badge>
        </Row>
        {panelError ? (
          <Callout tone="danger" title="初始化失败" icon="error">
            <Text size="sm">{panelError}</Text>
          </Callout>
        ) : (
          <Row gap="sm" align="center">
            <Spinner label="正在加载微信桥接状态" labelHidden />
            <Text muted size="sm">
              正在读取本地 iLink 状态...
            </Text>
          </Row>
        )}
      </Stack>
    )
  }

  const badge = statusBadgeMeta(snap.connectionState)
  const isBusy = busy !== null
  const entryBotOptions = buildBotOptions(snap, snap.config.entryBot)
  const defaultBotOptions = buildBotOptions(snap, snap.config.defaultBot)
  const sessionPolicy = snap.config.sessionPolicy

  const handleGenerateQr = () => {
    set(confirmLogoutAtom, false)
    void runAction('qr', () => plugin.request('weixin.qr.generate'))
  }

  const handleVerifySubmit = (value?: string) => {
    const code = (value ?? read(verifyCodeAtom)).trim()
    if (!code) return
    void runAction('verify', async () => {
      const next = await plugin.request('weixin.qr.verify', { code })
      set(verifyCodeAtom, '')
      return next
    })
  }

  const handleCancelQr = () => {
    void runAction('cancelQr', () => plugin.request('weixin.qr.cancel'))
  }

  const handleStart = () => {
    void runAction('start', () => plugin.request('weixin.daemon.start'))
  }

  const handleStop = () => {
    void runAction('stop', () => plugin.request('weixin.daemon.stop'))
  }

  const handleRestart = () => {
    void runAction('restart', () => plugin.request('weixin.daemon.restart'))
  }

  const handleLogout = () => {
    set(confirmLogoutAtom, false)
    void runAction('logout', () => plugin.request('weixin.account.logout'))
  }

  const handleRefreshBots = () => {
    void runAction('bots', () => plugin.request('weixin.bots.refresh'))
  }

  const handleModeChange = (value: string) => {
    const routingMode: RoutingMode = value === 'direct' ? 'direct' : 'unified'
    void runAction('config', () => plugin.request('weixin.config.update', { routingMode }))
  }

  const handleEntryBotChange = (entryBot: string) => {
    void runAction('config', () => plugin.request('weixin.config.update', { entryBot }))
  }

  const handleDefaultBotChange = (defaultBot: string) => {
    void runAction('config', () => plugin.request('weixin.config.update', { defaultBot }))
  }

  const handleAutoStartChange = (autoStart: boolean) => {
    void runAction('config', () => plugin.request('weixin.config.update', { autoStart }))
  }

  const handleSessionPolicyChange = (
    sessionPolicy: Partial<WeixinSnapshot['config']['sessionPolicy']>
  ) => {
    void runAction('config', () => plugin.request('weixin.config.update', { sessionPolicy }))
  }

  const handleClearActivity = () => {
    void runAction('clearActivity', () => plugin.request('weixin.activity.clear'))
  }

  const handleSaveQrSvg = () => {
    if (!snap.qr.svgQr) return
    void files.saveAs({
      suggestedName: 'wechat-clawbot-qrcode.svg',
      mimeType: 'image/svg+xml',
      data: snap.qr.svgQr
    })
  }

  return (
    <Stack gap="md">
      {/* Header */}
      <Row justify="between" align="center" wrap>
        <Stack gap="none">
          <Heading level={2}>WeChat ClawBot</Heading>
          <Text muted size="xs">
            直连官方腾讯 iLink 协议 · 无云端中转
          </Text>
        </Stack>
        <Badge tone={badge.tone}>{badge.label}</Badge>
      </Row>

      {(panelError || snap.lastError) && (
        <Callout tone="danger" title="桥接提示" icon="warning">
          <Text size="sm">{panelError || snap.lastError}</Text>
        </Callout>
      )}

      {/* 1. Connection & Daemon Status Card */}
      <Card
        title="连接与监听状态"
        description={
          snap.bound
            ? '仅允许已扫码绑定的微信主人账号收发消息'
            : '点击下方按钮生成二维码，使用手机微信扫码绑定'
        }
      >
        <Stack gap="sm">
          <KeyValue
            label="绑定信息"
            items={[
              {
                label: 'Bot ID',
                value: snap.botId ?? '未绑定',
                code: Boolean(snap.botId),
                tone: snap.bound ? 'neutral' : 'warning'
              },
              {
                label: '主人微信 ID',
                value: snap.maskedOwnerUserId ?? '未锁定',
                code: Boolean(snap.maskedOwnerUserId)
              },
              {
                label: 'iLink 节点',
                value: snap.baseUrl.replace(/^https?:\/\//, ''),
                code: true
              }
            ]}
          />

          <Separator />

          {snap.bound ? (
            <Stack gap="xs">
              <Row gap="xs" wrap>
                {!snap.running ? (
                  <Button
                    variant="solid"
                    tone="accent"
                    size="sm"
                    icon="play"
                    disabled={isBusy}
                    onPress={handleStart}
                  >
                    启动监听
                  </Button>
                ) : (
                  <Button
                    variant="outline"
                    tone="warning"
                    size="sm"
                    icon="stop"
                    disabled={isBusy}
                    onPress={handleStop}
                  >
                    停止监听
                  </Button>
                )}
                <Button
                  variant="outline"
                  size="sm"
                  icon="refresh"
                  disabled={isBusy}
                  onPress={handleRestart}
                >
                  重启
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  icon="link"
                  disabled={isBusy}
                  onPress={handleGenerateQr}
                >
                  重新扫码
                </Button>
                {!confirmingLogout && (
                  <Button
                    variant="ghost"
                    tone="danger"
                    size="sm"
                    icon="delete"
                    disabled={isBusy}
                    onPress={() => set(confirmLogoutAtom, true)}
                  >
                    退出绑定
                  </Button>
                )}
              </Row>

              {confirmingLogout && (
                <Callout tone="danger" title="确认退出微信绑定？" icon="warning">
                  <Stack gap="xs">
                    <Text size="xs">
                      退出后将停止监听并清除本地保存的 Bot Token，下次使用需要重新扫码。
                    </Text>
                    <Row gap="xs">
                      <Button
                        variant="solid"
                        tone="danger"
                        size="xs"
                        disabled={isBusy}
                        onPress={handleLogout}
                      >
                        确认退出绑定
                      </Button>
                      <Button
                        variant="ghost"
                        size="xs"
                        disabled={isBusy}
                        onPress={() => set(confirmLogoutAtom, false)}
                      >
                        取消
                      </Button>
                    </Row>
                  </Stack>
                </Callout>
              )}
            </Stack>
          ) : (
            <Row gap="xs" wrap>
              <Button
                variant="solid"
                tone="accent"
                size="sm"
                icon="link"
                disabled={isBusy}
                onPress={handleGenerateQr}
              >
                {snap.qr.active ? '刷新二维码' : '生成微信扫码二维码'}
              </Button>
              {snap.qr.active && (
                <Button
                  variant="ghost"
                  size="sm"
                  icon="close"
                  disabled={isBusy}
                  onPress={handleCancelQr}
                >
                  取消扫码
                </Button>
              )}
            </Row>
          )}
        </Stack>
      </Card>

      {/* 2. QR Code Login Flow Card (shown while QR session is active or expired) */}
      {(snap.qr.active || snap.qr.status === 'expired') && (
        <Card title="微信扫码登录" description="等待微信扫码 → 已扫码，请在手机点确认 → 已连接">
          <Stack gap="sm">
            <Callout tone={qrStepTone(snap.qr.status)} title={qrStepTitle(snap.qr.status)} icon="info">
              <Text size="xs">{snap.qr.message}</Text>
            </Callout>

            {snap.qr.active && snap.qr.imagePath ? (
              <Box
                padding="sm"
                radius="md"
                border
                background="card"
                align="center"
                justify="center"
              >
                <Image
                  src={snap.qr.imagePath}
                  alt="微信 ClawBot 扫码二维码"
                  size="lg"
                  fit="contain"
                  rounded
                />
              </Box>
            ) : null}

            {snap.qr.active && !snap.qr.imagePath && snap.qr.unicodeQr ? (
              <Code block>{snap.qr.unicodeQr}</Code>
            ) : null}

            {snap.qr.needsVerifyCode && (
              <Box padding="sm" radius="md" border="warning" background="muted">
                <Stack gap="xs">
                  <Input
                    label="手机微信配对验证码"
                    placeholder="输入微信上显示的配对数字"
                    value={verifyCode}
                    invalid={Boolean(snap.qr.verifyError)}
                    disabled={isBusy}
                    onChange={(v) => set(verifyCodeAtom, v)}
                    onSubmit={(v) => handleVerifySubmit(v)}
                  />
                  {snap.qr.verifyError && (
                    <Text tone="danger" size="xs">
                      {snap.qr.verifyError}
                    </Text>
                  )}
                  <Row gap="xs">
                    <Button
                      variant="solid"
                      tone="accent"
                      size="sm"
                      icon="check"
                      disabled={isBusy || !verifyCode.trim()}
                      onPress={() => handleVerifySubmit()}
                    >
                      提交验证码
                    </Button>
                  </Row>
                </Stack>
              </Box>
            )}

            <Row gap="xs" wrap>
              <Button
                variant="outline"
                size="xs"
                icon="refresh"
                disabled={isBusy}
                onPress={handleGenerateQr}
              >
                刷新二维码
              </Button>
              {snap.qr.svgQr && (
                <Button
                  variant="ghost"
                  size="xs"
                  icon="download"
                  disabled={isBusy}
                  onPress={handleSaveQrSvg}
                >
                  保存 SVG
                </Button>
              )}
              {snap.qr.active && (
                <Button
                  variant="ghost"
                  size="xs"
                  icon="close"
                  disabled={isBusy}
                  onPress={handleCancelQr}
                >
                  关闭
                </Button>
              )}
            </Row>

            {snap.qr.active && snap.qr.imagePath && snap.qr.unicodeQr && (
              <Collapsible title="字符二维码备用视图" description="当图片无法显示时可展开扫描">
                <Code block>{snap.qr.unicodeQr}</Code>
              </Collapsible>
            )}
          </Stack>
        </Card>
      )}

      {/* 3. Bot Routing Configuration Card */}
      <Card title="Bot 路由配置" description="自动加载本机已安装的 Orca Bot">
        <Stack gap="sm">
          <RadioGroup
            label="消息路由模式"
            value={snap.config.routingMode}
            disabled={isBusy}
            onChange={handleModeChange}
            options={[
              {
                value: 'unified',
                label: '统一入口模式 (Unified Entry Bot)',
                description: '所有微信消息汇总至所选入口 Bot 主窗口，自动转发 @codex / @grok'
              },
              {
                value: 'direct',
                label: '直达各 Bot 子会话模式 (Direct Sub-chats)',
                description: '直接投递到各目标 Bot 的「微信 ClawBot」专属子会话'
              }
            ]}
          />

          <Separator />

          <Row justify="between" align="center">
            <Text size="xs" muted>
              已检测到 {snap.bots.length} 个本地 Orca Bot
            </Text>
            <IconButton
              icon="refresh"
              label="刷新 Orca Bot 列表"
              size="xs"
              variant="ghost"
              disabled={isBusy}
              onPress={handleRefreshBots}
            />
          </Row>

          {snap.config.routingMode === 'unified' && (
            <Select
              label="入口 Bot (Entry Bot)"
              value={snap.config.entryBot}
              options={entryBotOptions}
              disabled={isBusy}
              onChange={handleEntryBotChange}
            />
          )}

          <Select
            label="默认回答 Bot (Default Reply Bot)"
            value={snap.config.defaultBot}
            options={defaultBotOptions}
            disabled={isBusy}
            onChange={handleDefaultBotChange}
          />

          <Separator />

          {snap.config.routingMode === 'direct' ? (
            <Stack gap="xs">
              <Heading level={3}>直达会话策略</Heading>
              <Text muted size="xs">
                按目标 Bot 分别管理会话。换新只影响后续消息，不会中断旧任务。
              </Text>
              <Select
                label="空闲多久后换新"
                value={String(sessionPolicy.idleMinutes)}
                options={sessionLimitOptions(
                  [15, 30, 60, 120, 240, 480, 1440],
                  sessionPolicy.idleMinutes,
                  '分钟'
                )}
                disabled={isBusy}
                onChange={(value) => handleSessionPolicyChange({ idleMinutes: Number(value) })}
              />
              <Select
                label="每个会话消息上限"
                value={String(sessionPolicy.maxMessages)}
                options={sessionLimitOptions(
                  [10, 20, 30, 50, 100, 200],
                  sessionPolicy.maxMessages,
                  '条'
                )}
                disabled={isBusy}
                onChange={(value) => handleSessionPolicyChange({ maxMessages: Number(value) })}
              />
              <Text muted size="xs">
                只计算微信发给 Bot 的消息；达到上限后，下一条消息才换新会话。
              </Text>
              <Select
                label="每日换新时间（本地）"
                value={String(sessionPolicy.dailyResetHour)}
                options={[
                  { value: '-1', label: '关闭' },
                  ...Array.from({ length: 24 }, (_, hour) => ({
                    value: String(hour),
                    label: `${String(hour).padStart(2, '0')}:00`
                  }))
                ]}
                disabled={isBusy}
                onChange={(value) => handleSessionPolicyChange({ dailyResetHour: Number(value) })}
              />
              <Select
                label="手动切换会话"
                value={String(sessionPolicy.allowManualReset)}
                options={[
                  { value: 'true', label: '允许' },
                  { value: 'false', label: '关闭' }
                ]}
                disabled={isBusy}
                onChange={(value) => handleSessionPolicyChange({ allowManualReset: value === 'true' })}
              />
              <Text muted size="xs">
                允许手动切换时：<Code>/new [内容]</Code> 新开会话 · <Code>/continue [内容]</Code>{' '}
                继续会话；<Code>/status</Code> 查看会话状态。
              </Text>
            </Stack>
          ) : (
            <Text muted size="xs">
              会话策略仅适用于直达模式；请先将上方消息路由模式切换为「直达各 Bot 子会话模式」。
            </Text>
          )}

          <Switch
            label="插件启动时自动开始监听"
            checked={snap.config.autoStart}
            disabled={isBusy}
            onChange={handleAutoStartChange}
          />

          <Text muted size="xs">
            微信内置指令：<Code>/agents</Code> 查看列表 · <Code>/use codex</Code> 切换默认 ·{' '}
            <Code>@grok 问题</Code> 单次指定
          </Text>
        </Stack>
      </Card>

      {/* 4. Live Recent Activity Log Card */}
      <Card title="最近桥接动态" description="展示最近 20 条微信与 Orca 双向收发记录">
        <Stack gap="sm">
          <Row justify="between" align="center">
            <Badge tone="neutral">{snap.activity.length} 条记录</Badge>
            <Button
              variant="ghost"
              size="xs"
              icon="delete"
              disabled={isBusy || snap.activity.length === 0}
              onPress={handleClearActivity}
            >
              清空记录
            </Button>
          </Row>

          {snap.activity.length === 0 ? (
            <EmptyState
              icon="activity"
              title="暂无桥接记录"
              description="绑定微信并启动监听后，收发消息记录会实时显示在这里。"
            />
          ) : (
            <List label="最近微信桥接动态">
              {snap.activity.map((entry) => {
                const st = activityStatusBadge(entry.status)
                return (
                  <ListItem
                    key={entry.id}
                    icon={activityIcon(entry.direction)}
                    title={`${activityDirectionLabel(entry.direction)} · ${entry.botName}`}
                    description={entry.snippet}
                  >
                    <Row gap="xs" align="center">
                      <Badge tone={st.tone}>{st.label}</Badge>
                      <Text size="xs" muted>
                        <RelativeTime at={entry.timestamp} format="short" />
                      </Text>
                    </Row>
                  </ListItem>
                )
              })}
            </List>
          )}
        </Stack>
      </Card>
    </Stack>
  )
}
