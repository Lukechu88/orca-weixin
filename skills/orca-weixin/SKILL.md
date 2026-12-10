---
name: orca-weixin
description: 通过本地 WeChat ClawBot (官方腾讯 iLink 协议) Orca 插件直接向主人微信发送文本、图片、视频和文件附件，或处理跨 Bot 转发回传。当处理来自微信的消息或需要主动向微信推送结果/附件时使用此技能。
---

# WeChat ClawBot (`orca-weixin`) 通道技能

本插件在本地直接连接微信官方 `ilinkai.weixin.qq.com` 协议，凭据与状态安全保存在 `~/.orca-weixin/`（目录权限 `0700`，凭据权限 `0600`），无任何第三方中转服务器。

## 常用 CLI 命令

独立发送工具位于插件目录下的 `bin/orca-weixin.mjs`（零外部依赖）：

1. **发送文本回复到主人微信**（推荐多行文本先写入临时文件，切勿使用 heredoc）：
   ```bash
   node <pluginDir>/bin/orca-weixin.mjs send --text-file /tmp/wx-reply.txt
   ```
   单行简短进度消息也可直接用 `--text`：
   ```bash
   node <pluginDir>/bin/orca-weixin.mjs send --text "任务已完成，正在整理报告..."
   ```

2. **附带图片、视频或文件附件**（支持重复 `--file`，自动完成 AES-128-ECB 加密上传）：
   ```bash
   node <pluginDir>/bin/orca-weixin.mjs send --text-file /tmp/wx-reply.txt --file /path/to/chart.png --file /path/to/report.pdf
   ```

3. **查看绑定与配置状态**：
   ```bash
   node <pluginDir>/bin/orca-weixin.mjs status
   ```

## 消息路由与回复规范

- **普通微信提问（统一入口模式直接由入口 Bot 回答，或直达子会话模式）**：
  请务必使用 `orca orchestration reply --id <本消息id> --body <回答>`（多行内容可先写入临时文件再用 `--body-file`）回传给发起方，插件 Worker 会自动将你的回答分段推回主人微信并取消「正在输入」状态，无需重复调用 `send`（除非你需要额外附带 `--file` 图片/文件；若手动使用 `--req <reqId>` 发送，Worker 会自动去重避免重复发送）。
- **统一入口模式下的跨 Bot 转发（如 `@codex` / `@grok` / `@antigravity`）**：
  1. 执行提示中给出的 `orca orchestration send --to "bot:<目标Bot>" --type question ...` 命令，本轮简短回复「已转交 `<目标Bot>` 处理…」。
  2. 目标 Bot 回复唤醒你后，在回复开头加上 `【<目标Bot>】\n` 写入临时文件，调用 `node <pluginDir>/bin/orca-weixin.mjs send --text-file <临时文件>` 推回主人微信。

## 微信内置指令

- `/agents` 或 `/bots`：查看本机可用 Orca Bot 列表与当前默认 Bot。
- `/use <bot>` 或 `/agent <bot>`：切换默认回答 Bot。
- `@<bot> <问题>`：单条消息临时指定某个 Bot 回答。
