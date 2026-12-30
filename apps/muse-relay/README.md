# apps/muse-relay — 零知识端到端加密中转队列服务

用于在 **Windows 本机 `apps/muse-bridge`** 与 **Muse 云端** 之间进行纯出站、零知识密文中转：
- 双方仅主动发起 HTTPS 出站长轮询，**双方均不开放入站端口**，无需 frp / ngrok / 穿透。
- 中转服务器 **仅持有 `RELAY_HMAC_KEY` 用于验签**，**绝不持有 `MUSE_E2EE_PSK`**，无法解密任何消息或图片密文。
- 日志仅记录时间、方向、字节数、验签结果，不记录任何载荷内容。

## 接口清单（全部要求 HMAC-SHA256 签名）

请求头：
- `X-Relay-Timestamp`: 当前毫秒时间戳（防重放窗口 ±5 分钟）
- `X-Relay-Client`: `local` 或 `muse`
- `X-Relay-Signature`: `HMAC-SHA256(RELAY_HMAC_KEY, METHOD + "\n" + PATH_AND_QUERY + "\n" + TIMESTAMP + "\n" + SHA256_HEX(rawBody))`

端点：
- `POST /relay/inbox/push` — 本机推入站密文事件（`message_id` 幂等）
- `GET  /relay/inbox/pull?wait=25` — Muse 云端长轮询拉取入站密文（hold 25s）
- `POST /relay/inbox/ack` — Muse 确认已认领（`{ message_id }` 或 `{ message_ids: [...] }`）
- `POST /relay/outbox/push` — Muse 推加密回复（`message_id` 幂等）
- `GET  /relay/outbox/pull?wait=25` — 本机长轮询拉取加密回复（hold 25s）
- `POST /relay/outbox/ack` — 本机确认已发送
- `GET  /relay/health` — 双方心跳、队列深度、HMAC 密钥指纹前 8 位（不含内容）

## 服务器部署（Node.js >= 22.5 + Caddy/Nginx HTTPS）

```bash
# 仅复制 apps/muse-relay 到服务器，零第三方依赖（无需 npm install）
RELAY_HOST=127.0.0.1 \
RELAY_PORT=6200 \
RELAY_DB_PATH=/var/lib/feagle-muse-relay/relay.sqlite \
RELAY_HMAC_KEY=<64位十六进制密钥，由本机 feagle.cmd muse keys 生成> \
node src/index.js
```

反向代理（以 Caddy 为例，自动申请 HTTPS 证书）：
```caddyfile
relay.your-domain.com {
    reverse_proxy 127.0.0.1:6200 {
        flush_interval -1
    }
}
```
