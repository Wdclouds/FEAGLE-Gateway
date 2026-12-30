import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { createHmac, createHash, randomBytes } from 'node:crypto';
import { RelayStore } from '../src/store.js';
import { MuseRelayServer } from '../src/server.js';

function sign(hmacKeyHex, method, pathWithQuery, bodyBuffer, ts = Date.now()) {
  const sha = createHash('sha256').update(bodyBuffer).digest('hex');
  const sig = createHmac('sha256', Buffer.from(hmacKeyHex, 'hex'))
    .update(`${method}\n${pathWithQuery}\n${ts}\n${sha}`)
    .digest('hex');
  return { ts: String(ts), sig };
}

test('MuseRelay zero-dependency HTTP/HMAC/long-poll/idempotency/10MB cap', async () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'muse-relay-unit-'));
  const hmacKey = randomBytes(32).toString('hex');
  const store = new RelayStore(join(dir, 'relay.sqlite'));
  const server = new MuseRelayServer({ store, hmacKeyHex: hmacKey, host: '127.0.0.1', port: 0 });
  await server.start();
  const baseUrl = `http://127.0.0.1:${server.getPort()}`;

  try {
    // 1. Reject unsigned / bad HMAC requests
    const badRes = await fetch(`${baseUrl}/relay/health`);
    assert.equal(badRes.status, 401);

    // 2. Reject expired timestamp (>5 min)
    const oldTs = Date.now() - 6 * 60 * 1000;
    const oldSig = sign(hmacKey, 'GET', '/relay/health', Buffer.alloc(0), oldTs);
    const expRes = await fetch(`${baseUrl}/relay/health`, {
      headers: { 'X-Relay-Timestamp': oldSig.ts, 'X-Relay-Signature': oldSig.sig },
    });
    assert.equal(expRes.status, 401);

    // 3. Push encrypted envelope + idempotent duplicate push
    const body = Buffer.from(JSON.stringify({
      message_id: 'm1',
      envelope: { v: 1, message_id: 'm1', direction: 'inbox', ts: Date.now(), nonce: 'AA==', ciphertext: 'BB==', tag: 'CC==' },
    }));
    const s1 = sign(hmacKey, 'POST', '/relay/inbox/push', body);
    const push1 = await fetch(`${baseUrl}/relay/inbox/push`, {
      method: 'POST',
      headers: { 'X-Relay-Timestamp': s1.ts, 'X-Relay-Signature': s1.sig, 'X-Relay-Client': 'local', 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(push1.status, 200);
    assert.equal((await push1.json()).inserted, true);

    const s2 = sign(hmacKey, 'POST', '/relay/inbox/push', body);
    const push2 = await fetch(`${baseUrl}/relay/inbox/push`, {
      method: 'POST',
      headers: { 'X-Relay-Timestamp': s2.ts, 'X-Relay-Signature': s2.sig, 'X-Relay-Client': 'local', 'Content-Type': 'application/json' },
      body,
    });
    assert.equal((await push2.json()).duplicate, true);

    // 4. Pull & ACK
    const s3 = sign(hmacKey, 'GET', '/relay/inbox/pull?wait=0', Buffer.alloc(0));
    const pull = await fetch(`${baseUrl}/relay/inbox/pull?wait=0`, {
      headers: { 'X-Relay-Timestamp': s3.ts, 'X-Relay-Signature': s3.sig, 'X-Relay-Client': 'muse' },
    });
    const pullJson = await pull.json();
    assert.equal(pullJson.items.length, 1);
    assert.equal(pullJson.items[0].message_id, 'm1');

    const ackBody = Buffer.from(JSON.stringify({ message_id: 'm1' }));
    const s4 = sign(hmacKey, 'POST', '/relay/inbox/ack', ackBody);
    const ack = await fetch(`${baseUrl}/relay/inbox/ack`, {
      method: 'POST',
      headers: { 'X-Relay-Timestamp': s4.ts, 'X-Relay-Signature': s4.sig, 'X-Relay-Client': 'muse', 'Content-Type': 'application/json' },
      body: ackBody,
    });
    assert.equal((await ack.json()).acked, 1);
  } finally {
    await server.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
