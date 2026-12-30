import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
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
  decryptHybridPayload,
  decryptMediaWithSessionKey,
  encryptHybridPayload,
  encryptMediaWithSessionKey,
  generateRsaKeyPair,
  generateX25519KeyPair,
} from '../src/crypto.js';

async function museFetch(baseUrl, apiKey, method, pathWithQuery, bodyObj = null) {
  const res = await fetch(`${baseUrl}${pathWithQuery}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(bodyObj !== null ? { 'Content-Type': 'application/json; charset=utf-8' } : {}),
    },
    body: bodyObj !== null ? JSON.stringify(bodyObj) : undefined,
  });
  return { status: res.status, body: await res.json() };
}

test('Hybrid E2EE (RSA-OAEP + X25519) & single API key relay E2E', async () => {
  // First verify X25519 round-trip directly
  const x25519Pair = generateX25519KeyPair();
  const xEnc = encryptHybridPayload({
    recipientPublicKeyPem: x25519Pair.publicKeyPem,
    messageId: 'x_msg_1',
    direction: 'inbox',
    plaintextObj: { text: 'hello x25519' },
  });
  const xDec = decryptHybridPayload({
    x25519PrivateKeyPem: x25519Pair.privateKeyPem,
    envelope: xEnc.envelope,
    expectedDirection: 'inbox',
  });
  assert.equal(xDec.payload.text, 'hello x25519');

  // Full RSA-OAEP-SHA256 + AES-256-GCM E2E with real relay + outage drain
  const dir = mkdtempSync(join(os.tmpdir(), 'muse-relay-hybrid-e2e-'));
  const relayDbPath = join(dir, 'relay.sqlite');
  const ownerConfig = new OwnerConfigStore(join(dir, 'muse-secrets.json'));
  const museStore = new MuseStore({
    dbPath: join(dir, 'muse-bridge.sqlite'),
    mediaRoot: join(dir, 'media'),
  });

  // Simulate Muse cloud generating its own RSA-2048 keypair and sharing ONLY its public key
  const museRsa = generateRsaKeyPair();
  ownerConfig.setMusePublicKey(museRsa.publicKeyPem);
  ownerConfig.tryBind('10001', '主人', ownerConfig.getBindCode());

  const apiKey = ownerConfig.data.relayApiKey;

  let relayStore = new RelayStore(relayDbPath);
  let relayServer = new MuseRelayServer({ store: relayStore, apiKey, host: '127.0.0.1', port: 0 });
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
    debounceMs: 120,
    onInboxReady: () => relayClient?.notifyNewInbox(),
  });
  await bridgeServer.start();

  relayClient = new MuseRelayClient({
    relayUrl,
    relayApiKey: apiKey,
    getMusePublicKeyPem: () => ownerConfig.data.musePublicKeyPem,
    localRsaPrivateKeyPem: ownerConfig.data.localRsaPrivateKeyPem,
    localX25519PrivateKeyPem: ownerConfig.data.localX25519PrivateKeyPem,
    store: museStore,
    statusPath: join(dir, 'relay-status.json'),
    onOutboxEnqueued: () => void bridgeServer.flushOutbox(),
    longPollWaitSec: 1,
    pushIntervalMs: 80,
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
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('Timed out waiting for condition');
  };

  try {
    // 1. Private burst + image -> RSA-OAEP+AES-256-GCM push -> Muse decrypts with its private key
    const secretMarker = 'HYBRID_SECRET_MESSAGE_999';
    const tinyPngB64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    ws.send(JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      self_id: 999999,
      user_id: 10001,
      message_id: 501,
      raw_message: secretMarker,
      message: [
        { type: 'text', data: { text: secretMarker } },
        { type: 'image', data: { file: `base64://${tinyPngB64}` } },
      ],
      sender: { user_id: 10001, nickname: '主人' },
    }));

    const pull1 = await museFetch(relayUrl, apiKey, 'GET', '/relay/inbox/pull?wait=3&limit=10');
    assert.equal(pull1.status, 200);
    assert.equal(pull1.body.items.length, 1);

    // Relay DB must have zero plaintext
    const rawRows = relayStore.db.prepare('SELECT envelope_json FROM relay_queue').all();
    assert.ok(!rawRows[0].envelope_json.includes(secretMarker));

    const item = pull1.body.items[0];
    const dec = decryptHybridPayload({
      rsaPrivateKeyPem: museRsa.privateKeyPem,
      envelope: item.envelope,
      expectedDirection: 'inbox',
    });
    assert.equal(dec.payload.text, secretMarker);
    const decImg = decryptMediaWithSessionKey({
      sessionKey: dec.sessionKey,
      blob: item.media_blobs[0],
      expectedDirection: 'inbox',
    });
    assert.equal(decImg.buffer.toString('base64'), tinyPngB64);

    await museFetch(relayUrl, apiKey, 'POST', '/relay/inbox/ack', { message_id: item.message_id });

    // 2. Muse encrypts reply using Local X25519 Public Key -> Local decrypts and sends to WeChat with quote + image
    const replyMsgId = 'muse_hybrid_reply_1';
    const replyTs = Date.now();
    const replyEnc = encryptHybridPayload({
      recipientPublicKeyPem: ownerConfig.data.localX25519PublicKeyPem,
      messageId: replyMsgId,
      direction: 'outbox',
      timestamp: replyTs,
      plaintextObj: {
        chat_id: '10001',
        chat_type: 'private',
        reply_to_message_id: '501',
        text: 'Muse 非对称加密回复成功！',
      },
    });
    const replyImgBlob = encryptMediaWithSessionKey({
      sessionKey: replyEnc.sessionKey,
      messageId: replyMsgId,
      direction: 'outbox',
      timestamp: replyTs,
      buffer: Buffer.from(tinyPngB64, 'base64'),
      mimeType: 'image/png',
      filename: 'reply.png',
    });

    await museFetch(relayUrl, apiKey, 'POST', '/relay/outbox/push', {
      message_id: replyMsgId,
      envelope: replyEnc.envelope,
      media_blobs: [replyImgBlob],
    });

    await waitUntil(() => receivedActions.some(
      (a) => a.action === 'send_private_msg'
        && Array.isArray(a.params.message)
        && a.params.message.some((s) => s.type === 'reply' && s.data.id === '501')
        && a.params.message.some((s) => s.type === 'text' && s.data.text.includes('Muse 非对称加密回复成功'))
        && a.params.message.some((s) => s.type === 'image' && existsSync(s.data.file)),
    ));

    // 3. Outage & ordered backlog drain
    await relayServer.stop();
    relayStore.close();

    ws.send(JSON.stringify({
      post_type: 'message',
      message_type: 'private',
      self_id: 999999,
      user_id: 10001,
      message_id: 601,
      raw_message: '断网积压 A',
      message: [{ type: 'text', data: { text: '断网积压 A' } }],
      sender: { user_id: 10001, nickname: '主人' },
    }));
    await waitUntil(() => museStore.listUnpushedInbox(10).length === 1);
    await waitUntil(() => alerts.some((a) => a.type === 'relay_disconnected'));

    relayStore = new RelayStore(relayDbPath);
    relayServer = new MuseRelayServer({ store: relayStore, apiKey, host: '127.0.0.1', port: relayPort });
    await relayServer.start();

    await waitUntil(() => alerts.some((a) => a.type === 'relay_recovered'));
    const pullBacklog = await museFetch(relayUrl, apiKey, 'GET', '/relay/inbox/pull?wait=2&limit=10');
    assert.equal(pullBacklog.body.items.length, 1);
    const decBacklog = decryptHybridPayload({
      rsaPrivateKeyPem: museRsa.privateKeyPem,
      envelope: pullBacklog.body.items[0].envelope,
      expectedDirection: 'inbox',
    });
    assert.equal(decBacklog.payload.text, '断网积压 A');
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
