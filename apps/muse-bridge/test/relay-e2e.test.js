import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { RelayStore } from '../../muse-relay/src/store.js';
import { MuseRelayServer } from '../../muse-relay/src/server.js';
import { OwnerConfigStore } from '../src/policy.js';
import { MuseStore } from '../src/store.js';
import { MuseBridgeServer } from '../src/server.js';
import { MuseRelayClient } from '../src/relay-client.js';
import {
  decryptMediaBlob,
  decryptPayload,
  encryptMediaBlob,
  encryptPayload,
  signRelayRequest,
} from '../src/crypto.js';

async function signedMuseFetch(baseUrl, hmacKeyHex, method, pathWithQuery, bodyObj = null) {
  const bodyBuffer = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : Buffer.alloc(0);
  const { timestamp, signature } = signRelayRequest({
    hmacKeyHex,
    method,
    pathWithQuery,
    bodyBuffer,
  });
  const res = await fetch(`${baseUrl}${pathWithQuery}`, {
    method,
    headers: {
      'X-Relay-Timestamp': timestamp,
      'X-Relay-Client': 'muse',
      'X-Relay-Signature': signature,
      ...(bodyObj !== null ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    },
    body: bodyObj !== null ? bodyBuffer : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test('E2EE Zero-Knowledge Relay: full chain, ciphertext-only DB, 2.5s coalescing, outage backlog drain, idempotency, group readonly/shell-deny, 10MB cap', async () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'muse-relay-e2e-'));
  const relayDbPath = join(dir, 'relay.sqlite');
  const ownerConfig = new OwnerConfigStore(join(dir, 'muse-secrets.json'));
  const museStore = new MuseStore({
    dbPath: join(dir, 'muse-bridge.sqlite'),
    mediaRoot: join(dir, 'media'),
  });

  // Pre-bind owner cleanly
  const bindCode = ownerConfig.getBindCode();
  ownerConfig.tryBind('10001', '主人', bindCode);

  const e2eePsk = ownerConfig.data.e2eePsk;
  const hmacKey = ownerConfig.data.relayHmacKey;

  let relayStore = new RelayStore(relayDbPath);
  let relayServer = new MuseRelayServer({
    store: relayStore,
    hmacKeyHex: hmacKey,
    host: '127.0.0.1',
    port: 0,
  });
  await relayServer.start();
  const relayPort = relayServer.getPort();
  const relayUrl = `http://127.0.0.1:${relayPort}`;

  const alerts = [];
  let relayClient = null;
  const bridgeServer = new MuseBridgeServer({
    store: museStore,
    ownerConfig,
    wsHost: '127.0.0.1',
    wsPort: 0,
    hookApiHost: '127.0.0.1',
    hookApiPort: 0,
    minReplyDelayMs: 5,
    maxReplyDelayMs: 10,
    outboxPollMs: 40,
    debounceMs: 150, // Fast burst coalescing window for test
    onInboxReady: () => relayClient?.notifyNewInbox(),
  });
  await bridgeServer.start();

  relayClient = new MuseRelayClient({
    relayUrl,
    e2eePskHex: e2eePsk,
    hmacKeyHex: hmacKey,
    store: museStore,
    statusPath: join(dir, 'relay-status.json'),
    onOutboxEnqueued: () => void bridgeServer.flushOutbox(),
    longPollWaitSec: 1,
    pushIntervalMs: 100,
    onAlert: (a) => alerts.push(a),
  });
  relayClient.start();

  const { wsPort } = bridgeServer.getPorts();
  const receivedActions = [];
  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/ws`, {
    headers: { 'X-Self-ID': '999999', 'X-Client-Role': 'Universal' },
  });
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  ws.on('message', (raw) => {
    const req = JSON.parse(raw.toString('utf8'));
    receivedActions.push(req);
    ws.send(JSON.stringify({ status: 'ok', retcode: 0, data: { message_id: 9001 }, echo: req.echo }));
  });

  const waitUntil = async (fn, timeoutMs = 4000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (await fn()) return;
      await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error('Timed out waiting for condition');
  };

  try {
    // 1. 验收项 1 + 连发合并: 主人连发两条私聊 + 图片 -> 合并为 1 条加密推到中转
    const secretMarker = 'TOP_SECRET_PRIVATE_MESSAGE_XYZ987';
    const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    ws.send(JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      self_id: 999999,
      user_id: 10001,
      message_id: 501,
      raw_message: `${secretMarker} 第一句`,
      message: [
        { type: 'text', data: { text: `${secretMarker} 第一句` } },
        { type: 'image', data: { file: `base64://${tinyPngB64}` } },
      ],
      sender: { user_id: 10001, nickname: '主人' },
    }));
    ws.send(JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      self_id: 999999,
      user_id: 10001,
      message_id: 502,
      raw_message: '第二句补充',
      message: [{ type: 'text', data: { text: '第二句补充' } }],
      sender: { user_id: 10001, nickname: '主人' },
    }));

    // Muse 云端长轮询拉取
    const pull1 = await signedMuseFetch(relayUrl, hmacKey, 'GET', '/relay/inbox/pull?wait=3&limit=10');
    assert.equal(pull1.status, 200);
    assert.equal(pull1.body.items.length, 1);

    // 2. 验收项 2: 检查中转 SQLite 数据库中绝对不包含明文！
    const rawRows = relayStore.db.prepare('SELECT envelope_json, media_blobs_json FROM relay_queue').all();
    assert.equal(rawRows.length, 1);
    assert.ok(!rawRows[0].envelope_json.includes(secretMarker), 'Relay DB must NOT contain plaintext');
    assert.ok(!rawRows[0].envelope_json.includes('第一句'), 'Relay DB must NOT contain plaintext');

    // Muse 端解密校验 + 加密图片解密校验
    const item = pull1.body.items[0];
    const decrypted = decryptPayload({ pskHex: e2eePsk, envelope: item.envelope, expectedDirection: 'inbox' });
    assert.equal(decrypted.chat_id, '10001');
    assert.equal(decrypted.readonly, false);
    assert.equal(decrypted.text, `${secretMarker} 第一句\n第二句补充`);
    assert.equal(decrypted.raw_message_id, '502');
    assert.equal(item.media_blobs.length, 1);
    const decImg = decryptMediaBlob({ pskHex: e2eePsk, blob: item.media_blobs[0], expectedDirection: 'inbox' });
    assert.equal(decImg.buffer.toString('base64'), tinyPngB64);

    // Muse ACK 入站
    const ack1 = await signedMuseFetch(relayUrl, hmacKey, 'POST', '/relay/inbox/ack', { message_id: item.message_id });
    assert.equal(ack1.status, 200);
    assert.equal(ack1.body.acked, 1);

    // Muse 加密推回一条带引用气泡 + 加密图片的回复
    const replyMsgId = 'muse_reply_001';
    const replyTs = Date.now();
    const replyEnv = encryptPayload({
      pskHex: e2eePsk,
      messageId: replyMsgId,
      direction: 'outbox',
      timestamp: replyTs,
      plaintextObj: {
        chat_id: '10001',
        chat_type: 'private',
        reply_to_message_id: '502',
        text: 'Muse 云端已解密并回复你！',
      },
    });
    const replyMediaBlob = encryptMediaBlob({
      pskHex: e2eePsk,
      messageId: replyMsgId,
      direction: 'outbox',
      timestamp: replyTs,
      buffer: Buffer.from(tinyPngB64, 'base64'),
      mimeType: 'image/png',
      filename: 'muse_reply.png',
    });
    const pushReply = await signedMuseFetch(relayUrl, hmacKey, 'POST', '/relay/outbox/push', {
      message_id: replyMsgId,
      envelope: replyEnv,
      media_blobs: [replyMediaBlob],
    });
    assert.equal(pushReply.status, 200);

    // 验证本机自动拉取解密并通过 OneBot 发回微信（带引用气泡 + 图片）
    await waitUntil(() => receivedActions.some(
      (a) => a.action === 'send_private_msg'
        && Array.isArray(a.params.message)
        && a.params.message.some((s) => s.type === 'reply' && s.data.id === '502')
        && a.params.message.some((s) => s.type === 'text' && s.data.text.includes('Muse 云端已解密并回复你'))
        && a.params.message.some((s) => s.type === 'image' && existsSync(s.data.file)),
    ));

    // 幂等性校验：重复推相同 replyMsgId 不会导致微信收到重复回复
    const dupPush = await signedMuseFetch(relayUrl, hmacKey, 'POST', '/relay/outbox/push', {
      message_id: replyMsgId,
      envelope: replyEnv,
    });
    assert.equal(dupPush.body.duplicate, true);

    // 3. 验收项 3: 中转断连期间积压两条消息 -> 中转恢复后按顺序补推、单次断连+单次恢复告警
    await relayServer.stop();
    relayStore.close();

    ws.send(JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      self_id: 999999,
      user_id: 10001,
      message_id: 601,
      raw_message: '断网积压消息 1',
      message: [{ type: 'text', data: { text: '断网积压消息 1' } }],
      sender: { user_id: 10001, nickname: '主人' },
    }));
    await new Promise((r) => setTimeout(r, 250));
    ws.send(JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      self_id: 999999,
      user_id: 10001,
      message_id: 602,
      raw_message: '断网积压消息 2',
      message: [{ type: 'text', data: { text: '断网积压消息 2' } }],
      sender: { user_id: 10001, nickname: '主人' },
    }));
    await waitUntil(() => museStore.listUnpushedInbox(10).length === 2);
    await waitUntil(() => alerts.some((a) => a.type === 'relay_disconnected'));
    assert.equal(alerts.filter((a) => a.type === 'relay_disconnected').length, 1, 'Disconnect alert must fire only once');

    // 恢复中转服务（监听原端口）
    relayStore = new RelayStore(relayDbPath);
    relayServer = new MuseRelayServer({
      store: relayStore,
      hmacKeyHex: hmacKey,
      host: '127.0.0.1',
      port: relayPort,
    });
    await relayServer.start();

    await waitUntil(() => alerts.some((a) => a.type === 'relay_recovered'));
    assert.equal(alerts.filter((a) => a.type === 'relay_recovered').length, 1, 'Recovery alert must fire only once');

    const pullBacklog = await signedMuseFetch(relayUrl, hmacKey, 'GET', '/relay/inbox/pull?wait=2&limit=10');
    assert.equal(pullBacklog.body.items.length, 2);
    const dec1 = decryptPayload({ pskHex: e2eePsk, envelope: pullBacklog.body.items[0].envelope, expectedDirection: 'inbox' });
    const dec2 = decryptPayload({ pskHex: e2eePsk, envelope: pullBacklog.body.items[1].envelope, expectedDirection: 'inbox' });
    assert.equal(dec1.text, '断网积压消息 1');
    assert.equal(dec2.text, '断网积压消息 2');

    // 4. 验收项 4: 群聊 @ 唤醒带 readonly=true，群聊 Shell 硬拦截，陌生人丢弃，白名单禁止微信提权
    ws.send(JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      self_id: 999999,
      group_id: 88888,
      user_id: 30003,
      message_id: 701,
      raw_message: '[CQ:at,qq=999999] 帮我总结群聊',
      message: [{ type: 'at', data: { qq: '999999' } }, { type: 'text', data: { text: ' 帮我总结群聊' } }],
      sender: { user_id: 30003, nickname: '群友' },
    }));
    ws.send(JSON.stringify({
      post_type: 'message',
      message_type: 'group',
      self_id: 999999,
      group_id: 88888,
      user_id: 10001,
      message_id: 702,
      raw_message: '[CQ:at,qq=999999] /sh rm -rf /',
      message: [{ type: 'at', data: { qq: '999999' } }, { type: 'text', data: { text: ' /sh rm -rf /' } }],
      sender: { user_id: 10001, nickname: '主人' },
    }));
    ws.send(JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      self_id: 999999,
      user_id: 40004,
      message_id: 703,
      raw_message: '陌生人试探',
      message: [{ type: 'text', data: { text: '陌生人试探' } }],
      sender: { user_id: 40004, nickname: '陌生人' },
    }));

    // 先 ACK 前两条积压，再拉群聊 @ 唤醒消息
    await signedMuseFetch(relayUrl, hmacKey, 'POST', '/relay/inbox/ack', {
      message_ids: pullBacklog.body.items.map((x) => x.message_id),
    });
    const pullGroup = await signedMuseFetch(relayUrl, hmacKey, 'GET', '/relay/inbox/pull?wait=2&limit=10');
    assert.equal(pullGroup.body.items.length, 1);
    const decGroup = decryptPayload({ pskHex: e2eePsk, envelope: pullGroup.body.items[0].envelope, expectedDirection: 'inbox' });
    assert.equal(decGroup.chat_id, '88888');
    assert.equal(decGroup.readonly, true);
    assert.equal(decGroup.text, '帮我总结群聊');

    // 验证白名单单向锁拒绝微信来源
    assert.equal(ownerConfig.allowSender('40004', 'wechat').ok, false);
    assert.equal(ownerConfig.allowSender('40004', 'local_cli').ok, true);

    // 验证 10MB 媒体上限明确报错
    assert.throws(
      () => encryptMediaBlob({
        pskHex: e2eePsk,
        messageId: 'oversize',
        direction: 'inbox',
        buffer: Buffer.alloc(10 * 1024 * 1024 + 1),
      }),
      /exceeds 10MB/,
    );

    // 验证 /relay/health 不含明文内容且返回队列深度与双方心跳
    const health = await signedMuseFetch(relayUrl, hmacKey, 'GET', '/relay/health');
    assert.equal(health.status, 200);
    assert.equal(health.body.ok, true);
    assert.ok(health.body.heartbeats.local);
    assert.ok(health.body.heartbeats.muse);
    assert.ok(!JSON.stringify(health.body).includes(secretMarker));
  } finally {
    relayClient.stop();
    ws.close();
    await bridgeServer.stop();
    await relayServer.stop();
    museStore.close();
    relayStore.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
