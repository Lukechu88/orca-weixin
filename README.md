# WeChat ClawBot for Orca (`orca-weixin`)

> 直接在 [Orca](https://orca.stably.ai) 右侧栏图形化连接 **微信 ClawBot（官方腾讯 iLink 协议 `ilinkai.weixin.qq.com`）** 到本机所有 Orca Bot —— 无需云端中转服务器，无需配置 OpenClaw 模型，零第三方运行时依赖，纯本地直连。

[中文文档](#中文指南) | [English Documentation](#english-guide)

---

## 中文指南

### ✨ 核心特性

- **图形化扫码绑定**：在 Orca 右侧栏打开 **WeChat ClawBot** 面板，一键生成内联二维码（纯本地生成 PNG/SVG/字符码，零外部图片请求泄漏），实时显示扫码状态（`等待微信扫码` → `已扫码，请在手机点确认` → `已连接`），原生支持微信 `need_verifycode` 配对数字验证码与 IDC 节点自动切换（`scaned_but_redirect`）。
- **双路由模式自由切换**：
  1. **统一入口模式（Unified Entry Bot）**：所有微信消息统一汇总到所选入口 Bot（如 `WeChat-Bot` / `ClawBot`）的主窗口，在微信中发 `@codex` / `@grok` / `@antigravity` 时由入口 Bot 转发并展示回答卡片，100% 微信对话尽收一窗。
  2. **直达各 Bot 子会话模式（Direct Multi-Bot Sub-chats）**：直接把消息投递到各目标 Bot 的「微信 ClawBot」专属子会话，由后台桥接器自动回传结果。
- **微信内置路由指令**：
  - `/agents` 或 `/bots`：列出本机已安装的 Orca Bot 及当前默认回答 Bot
  - `/use <bot>` 或 `/agent <bot>`：切换默认回答 Bot（如 `/use codex`、`/use grok`）
  - `@<bot> <内容>`：单条消息临时指定某个 Bot 回答（支持别名如 `@ag`、`@gpt`、`@clawbot`）
- **完整官方 iLink 协议能力**：
  - 无损 uint64 JSON 解析（精确保留 `message_id` / `msg_id` / `svr_id`，避免 JS 浮点数精度丢失）
  - 35s 长轮询 `getupdates`、`get_updates_buf` 断点续传、`-14` 登录过期自动提醒
  - 自动「正在输入中」状态保持与回复后取消（`getconfig` + `sendtyping`）
  - 长文本智能分段发送、引用消息（`ref_msg`）与语音转文字（`voice_item.text`）提取
  - AES-128-ECB CDN 加密媒体双向传输（图片、视频、文件附件）
- **独立 CLI 助手 + Agent Skill**：内置零依赖 `bin/orca-weixin.mjs` 与 `skills/orca-weixin/SKILL.md`，Orca Bot 可随时向主人微信推送图片、PDF、压缩包或进度消息。
- **隐私与安全模型**：
  - 本地直连腾讯官方 `https://ilinkai.weixin.qq.com`，**零第三方中转服务器**
  - 严格锁定 `allowFrom` 为扫码绑定时的微信主人 `ilink_user_id`，自动拒收其他陌生账号消息
  - 本地凭据目录 `~/.orca-weixin/` 强制 `0700` 权限，凭据文件强制 `0600` 权限

### 直达模式的会话管理

默认路由仍是**统一入口**。在 **Bot 路由配置 → 直达各 Bot 子会话模式** 下，插件按微信绑定和目标 Bot 分别管理会话。首次使用（包括从旧版本升级后）会新建专属会话，不接管已有同名会话或 Home Chat。

默认在距上次成功投递满 **60 分钟**、已投递 **30 条**微信消息，或跨过本机时间 **04:00** 后，收到下一条消息时开新会话。三项规则可以分别调整或关闭。换新不会中断旧任务，旧会话的回复仍会转发到微信。

| 微信指令 | 效果 |
|---|---|
| `/status` | 查看当前会话、计数、下一条消息的去向和换新规则。 |
| `/new` | 下一条消息开新会话。也可以直接发送 `/new 帮我整理会议记录`。 |
| `/continue` | 即将换新时保留当前会话；已换新后回到上一个仍开放的会话。可附带问题，投递成功后重新计数。 |
| `@codex /new 检查测试` | 仅切换指定 Bot 的会话，不改变默认 Bot。 |

单独发送指令不调用模型。面板可关闭手动切换，`/status` 仍可用。`~/.orca-weixin/sessions.json` 只记录会话定位信息、计数、时间和待执行的指令，不保存消息正文；重启保留，退出绑定时清除。旧版 Orca 若不支持 `orca bot chats`，普通消息仍按「微信 ClawBot」标题投递，不支持会话轮换与上述指令。

### 🔌 发送方终端与回复读取（orchestration 要求）

`orca orchestration send` 必须知道「谁在发」——它要求一个在线 Orca 终端的 handle，而插件 worker 进程本身没有终端身份（直接调用会得到 `no_active_sender_terminal`）。插件按以下顺序解析发送方，并把最终 handle 记在 `~/.orca-weixin/config.json` 的 `terminalHandle`：

1. `ORCA_TERMINAL_HANDLE` 环境变量（在 Orca 终端里运行时自动存在）
2. `config.json` 里的 `terminalHandle`
3. 标题含 `wechat` / `weixin` / `claw` / `bridge` 的在线终端
4. 以上都没有时，插件自动 `orca terminal create` 一个名为 **WeChat Bridge** 的后台终端（`while :; do sleep 3600; done` + `--keep-open`）并写回配置（60 秒限流，不会每来一条消息就开一个 tab）

机器人回复的读取**不依赖**这个 handle：回复转发轮询用 `orca orchestration inbox --json --full`，再按插件自己发出的 `requestId` 精确匹配，所以发送终端之后被关掉也不会丢回答。

### 🧯 投递失败排查

微信里看到 `⚠️ 投递失败` 时，先看 `~/.orca-weixin/errors.log`（插件自动写入，512KB 轮转、保留末 200KB），里面有完整的 CLI argv、退出码与 stderr。

| 报错关键字 | 含义 | 处理 |
|---|---|---|
| `no_active_sender_terminal` | 插件进程拿不到终端身份 | 删掉 `config.json` 里的 `terminalHandle` 让插件自动重建，或手动填一个在线终端 handle |
| `terminal_not_found` | 目标终端/pane 已关闭 | 在 Orca 里打开该 Bot 的 Home Chat 保持活跃 |
| `No bot named` / `bot_not_found` | 配置里的 Bot 名不存在 | 面板里改「入口 Bot / 默认回答 Bot」，或用 `/bots` 在微信里查当前列表 |
| `ENOENT` | 找不到 `orca` 可执行文件 | 确认 Orca 安装在 `/Applications/Orca.app` |

手动复现一次投递（把 handle 换成 `orca terminal list --json` 里的在线终端）：

```bash
orca orchestration send --from term_xxxx --to bot:你的Bot名 --type question \
  --subject "手动测试" --body-file /tmp/t.txt --json
```

### 🔄 同绑定原地升级与排空（Safe Same-Binding Upgrade）

所有绑定凭据、接收游标和待回传请求都保存在 `~/.orca-weixin/`，且普通停止/升级不会清空它们：
- `account.json`：iLink 绑定凭据（仅执行 **退出绑定 / logout** 时才清除）
- `sync-buf.json`：`get_updates_buf` 接收游标（在每批微信消息投递完成后原子落盘）
- `pending-reqs.json`：尚未回传给微信的请求队列（`0600` 权限，24h 有效期；停止监听时不清空，重启/升级后自动恢复并继续转发）

推荐升级步骤：
1. 在 Orca 命令面板运行 **`WeChat ClawBot: Drain & Stop for Upgrade`**（或点击面板里的 **停止**）：插件会先停止拉取新的微信消息、等待当前批次投递与游标落盘、再对 `orchestration inbox` 做排空转发并等待两个后台循环完全退出。
2. 如需检查或导出尚未完成的待回传请求，执行：
   ```bash
   node <pluginDir>/bin/orca-weixin.mjs pending
   ```
3. 升级/重装插件并重新启动监听，原有的绑定、接收游标及未完成的 `pending-reqs.json` 会自动无缝续传。

### 📦 一行命令安装

```bash
orca plugin install https://github.com/Lukechu88/orca-weixin --approve
```

> **关于 Plugin ID 说明**：Orca 保留了 `orca-` 前缀用于官方目录，因此本插件在 GitHub 仓库 `Lukechu88/orca-weixin` 中使用 `"id": "weixin-clawbot"`，安装后的插件标识为 **`lukechu88.weixin-clawbot`**，显示名称为 **WeChat ClawBot**。

### 🚀 快速开始

1. 在 Orca 右侧活动栏点击 **WeChat ClawBot** 图标打开面板（或通过命令面板执行 `WeChat ClawBot: Show Bridge Status`）。
2. 点击 **「生成微信扫码二维码」**，用手机微信扫码并在手机上点击确认。
   - 若微信提示配对数字，直接在面板出现的验证码输入框中输入数字并提交即可。
3. 绑定成功后会自动启动本地监听；你可以随时在面板顶部一键 **停止 / 启动 / 重启** 或 **退出绑定**。
4. 在 **Bot 路由配置** 卡片中选择路由模式（统一入口 / 直达子会话）以及你的入口 Bot、默认回答 Bot。
5. 打开手机微信直接发消息，或试试 `/agents`、`/use codex`、`@grok 帮我总结今天的新闻`！

### 📎 让 Orca Bot 主动向微信发送图片/文件

插件内置了独立的零依赖命令行工具 `bin/orca-weixin.mjs`（与面板共享 `~/.orca-weixin/` 凭据）：

```bash
# 发送文本文件 + 图片/PDF 附件
node <pluginDir>/bin/orca-weixin.mjs send --text-file /tmp/reply.txt --file /path/to/chart.png --file /path/to/report.pdf

# 查看当前绑定状态
node <pluginDir>/bin/orca-weixin.mjs status
```

配套的 Agent 技能文档位于 [`skills/orca-weixin/SKILL.md`](skills/orca-weixin/SKILL.md)。

---

## English Guide

### ✨ Features

- **Native Orca Sidebar GUI (`worker-panel`)**: Built with Orca's native TSX Components panel (supports both light & dark themes automatically) + an out-of-process TypeScript worker with **zero npm runtime dependencies**.
- **Inline Local QR Login**: Generates scannable QR codes locally (pure TypeScript ISO/IEC 18004 encoder producing PNG, SVG, and Unicode fallback — zero external image leaks), displays live scan progress (`Waiting` → `Scanned` → `Connected`), handles IDC redirects (`scaned_but_redirect`), and prompts inline for `need_verifycode` pairing digits.
- **Two Flexible Bot Routing Modes**:
  1. **Unified Entry Bot**: Funnels 100% of WeChat traffic into one chosen Entry Bot's Home Chat (e.g. `WeChat-Bot` / `ClawBot`) and forwards `@codex` / `@grok` / `@antigravity` from there so every WeChat conversation stays visible in one place.
  2. **Direct Multi-Bot Sub-chats**: Routes messages directly to each target bot's dedicated `"微信 ClawBot"` sub-chat.
- **Built-in WeChat Chat Commands**:
  - `/agents` or `/bots` — list local Orca bots and current default
  - `/use <bot>` or `/agent <bot>` — switch the default reply bot
  - `@<bot> <message>` — one-shot routing to a specific bot
- **Full Official Tencent iLink Protocol**:
  - Lossless uint64 JSON parsing (`message_id`, `msg_id`, `svr_id`)
  - 35s long-poll `getupdates` with persisted `get_updates_buf` and `-14` stale-token detection
  - Typing indicator keep-alive (`getconfig` + `sendtyping` `TYPING` / `CANCEL`)
  - Automatic chunking for long replies, quoted message (`ref_msg`) & voice STT (`voice_item.text`) extraction
  - AES-128-ECB CDN upload & download for images, videos, and files
- **Security First**:
  - Connects directly from your machine to `https://ilinkai.weixin.qq.com` — **no cloud relay, no third-party proxy**
  - Strictly locks `allowFrom` to the `ilink_user_id` that scanned the QR code
  - Stores credentials locally under `~/.orca-weixin/` with `0700` directory and `0600` file permissions

### 📦 Install

```bash
orca plugin install https://github.com/Lukechu88/orca-weixin --approve
```

> **Plugin Identity Note**: Orca reserves plugin IDs starting with `orca-` for its official catalog. This repository (`Lukechu88/orca-weixin`) therefore uses `"id": "weixin-clawbot"` in `orca-plugin.json`, installing cleanly as **`lukechu88.weixin-clawbot`** (`WeChat ClawBot`).

### 🚀 Quick Start

1. Open the **WeChat ClawBot** panel in Orca's right sidebar.
2. Click **Generate QR Code (生成微信扫码二维码)** and scan it with WeChat on your phone (enter pairing digits inline if prompted).
3. Pick your routing mode (**Unified Entry Bot** or **Direct Sub-chats**) and select your Entry / Default bots.
4. Message your ClawBot from WeChat — use `@codex`, `@grok`, `/use <bot>`, or `/agents` anytime!

### Managing Direct sub-chats

**Unified Entry Bot** remains the default. Select **Direct Sub-chats** in the routing panel to manage conversations separately for each WeChat binding and target bot. The first message, including after an upgrade from a version without session tracking, starts a dedicated chat rather than adopting an existing chat by title or using the Home Chat.

The next message starts a new chat after **60 minutes** since the last successful send, **30** delivered WeChat messages, or **04:00** local time, whichever comes first. You can change or disable each rule independently. Earlier tasks keep running and their replies still reach WeChat.

| WeChat command | Effect |
|---|---|
| `/status` | Show the current chat, message count, next destination and rotation rules. |
| `/new` | Start fresh on the next message, or send a question immediately with `/new Summarize these notes`. |
| `/continue` | Cancel an upcoming reset or return to the previous open chat after a switch. Optionally include a question. The count restarts on successful delivery. |
| `@codex /new Check the tests` | Start a new chat for one bot without changing the default bot. |

Standalone commands do not call a model. Disabling manual switching leaves `/status` available. `~/.orca-weixin/sessions.json` stores chat references, counts, timestamps and pending choices, not message bodies. It survives restarts and is cleared on logout. On older Orca versions without `orca bot chats`, ordinary messages still use the `微信 ClawBot` title; rotation and session commands are unavailable.

### 🛠️ Development & Verification

```bash
orca plugin validate .
orca plugin test .
orca plugin check .
```

### 📄 License

MIT © [Lukechu88](https://github.com/Lukechu88)
