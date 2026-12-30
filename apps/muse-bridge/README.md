# apps/muse-bridge — FEAGLE-Gateway ↔ Muse 本机桥接模块

## 架构选型说明（OneBot v11 反向 WS vs Gateway HTTP `/inbound`）

本模块采用 **OneBot v11 反向 WebSocket (`ws://127.0.0.1:6199/ws`)** 对接 `apps/bridge`，而非接管 `apps/gateway` 的 `POST http://127.0.0.1:6185/inbound`：

1. **零侵入解耦**：`apps/gateway` 已占用 `:6185/inbound` 负责四层漏斗与 Pi 智能体；`apps/bridge` 内置的 `OneBotClient` 原生支持向 `ws://127.0.0.1:6199/ws` 建立反向长连接，无需改造 `apps/gateway` 或重写 `apps/bridge` 核心。
2. **双路并存**：`apps/gateway`（`:6185`）与 `apps/muse-bridge`（`:6199`）可并行运行，互不抢占端口。
3. **出站能力复用**：通过 OneBot v11 `send_private_msg` / `send_group_msg` 发送文本、`[CQ:reply,id=...]` 引用回复和 `[CQ:image,file=...]` 图片；`apps/bridge` 侧直接复用 `OutboundImageStore` HTTP 流式直拉向平板发送大图。

## 数据流与本机接口

- **OneBot v11 Reverse WS**：`ws://127.0.0.1:6199/ws`（仅本机回环）
- **本地 SQLite 队列**：`data/muse/muse-bridge.sqlite`（WAL + `busy_timeout=5000`）
  - `inbox_events`：结构化收件箱（`chatId` / `senderId` / `messageType` / `text` / `mediaPaths` / `commandTier` / `status`）
  - `outbox_replies`：出站回复队列（支持拟人随机延迟与引用回复）
  - `pending_confirmations`：主人执行类指令二次确认表
  - `audit_logs`：脱敏审计日志
- **本机 Muse Hook HTTP API**：`http://127.0.0.1:6198`（需携带 `data/muse/muse-secrets.json` 中的 `localApiToken`）
  - `GET /health`
  - `POST /inbox/claim?worker=muse`
  - `GET /inbox?status=pending`
  - `POST /outbox/reply`

## 权限与安全红线

- **首次主人绑定**：运行 `.\feagle.cmd muse bind` 获取一次性绑定码 `MUSE-XXXX-XXXX`，在微信私聊发送 `/bind MUSE-XXXX-XXXX` 完成绑定。
- **陌生人私聊**：默认丢弃（`status=dropped`）并写入脱敏审计日志。
- **群聊策略**：默认只读观测（`observe`）；`@` 唤醒仅允许普通问答；**硬拦截**所有 Shell/文件修改类指令并记录审计。
- **私聊分级**：查询类直接入队；执行类（改文件/跑命令/发消息给他人）强制要求回复 `确认 <CODE>` 二次确认。
- **密钥与脱敏**：所有密钥仅存 `data/muse/muse-secrets.json`（已 `.gitignore`），不向任何第三方服务器发送聊天内容，所有日志自动抹去 `sk-*`、`ghp_*`、JWT、`Bearer` Token。

## 媒体支持边界

| 媒体类型 | 接收（微信 → Muse） | 发送（Muse → 微信） | 说明 |
| --- | --- | --- | --- |
| 图片 | 支持（落盘至 `data/muse/media/images/`） | 支持（复用 `OutboundImageStore` 流式直拉） | 已打通 |
| 文件 | 支持（落盘至 `data/muse/media/files/`） | 暂不支持（返回 `unsupported_outbound_media`） | 受限于 Android Hook 协议当前仅实现 `send_text` / `send_image` |
| 语音 | 支持（落盘至 `data/muse/media/voice/`） | 暂不支持（返回 `unsupported_outbound_media`） | 同上 |
| 引用回复 | 支持解析 `reply` 段 | 支持 `[CQ:reply,id=...]`（Bridge 端反查原消息并附加引用上下文） | Android Hook 暂未暴露微信原生 XML 引用气泡接口，当前以结构化引用头呈现 |
