import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { RelayStore } from '../src/store.js';
import { MuseRelayServer } from '../src/server.js';

test('MuseRelay zero-dependency single API key auth, idempotency, pull & ack', async () => {
  const dir = mkdtempSync(join(os.tmpdir(), 'muse-relay-unit-'));
  const apiKey = randomBytes(32).toString('hex');
  const store = new RelayStore(join(dir, 'relay.sqlite'));
  const server = new MuseRelayServer({ store, apiKey, host: '127.0.0.1', port: 0 });
  await server.start();
  const baseUrl = `http://127.0.0.1:${server.getPort()}`;

  try {
    // 1. Reject missing or wrong API key
    assert.equal((await fetch(`${baseUrl}/relay/health`)).status, 401);
    assert.equal((await fetch(`${baseUrl}/relay/health`, {
      headers: { Authorization: 'Bearer wrong_key_123456789012345678901234567890' },
    })).status, 401);

    // 2. Accept Authorization: Bearer <apiKey> and X-Relay-Key: <apiKey>
    const h1 = await fetch(`${baseUrl}/relay/health`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    assert.equal(h1.status, 200);
    const h2 = await fetch(`${baseUrl}/relay/health`, {
      headers: { 'X-Relay-Key': apiKey },
    });
    assert.equal(h2.status, 200);

    // 3. Push encrypted envelope + idempotent duplicate push
    const body = JSON.stringify({
      message_id: 'm1',
      envelope: { v: 2, alg: 'rsa-oaep-sha256+aes-256-gcm', message_id: 'm1', direction: 'inbox', ts: Date.now(), encrypted_key: 'AA==', nonce: 'BB==', ciphertext: 'CC==', tag: 'DD==' },
    });
    const push1 = await fetch(`${baseUrl}/relay/inbox/push`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body,
    });
    assert.equal(push1.status, 200);
    assert.equal((await push1.json()).inserted, true);

    const push2 = await fetch(`${baseUrl}/relay/inbox/push`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body,
    });
    assert.equal((await push2.json()).duplicate, true);

    // 4. Pull & ACK (without X-Relay-Client header -> auto-inferred as 'muse')
    const pull = await fetch(`${baseUrl}/relay/inbox/pull?wait=0`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const pullJson = await pull.json();
    assert.equal(pullJson.items.length, 1);
    assert.equal(pullJson.items[0].message_id, 'm1');

    const ack = await fetch(`${baseUrl}/relay/inbox/ack`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message_id: 'm1' }),
    });
    assert.equal((await ack.json()).acked, 1);

    const healthAfter = await (await fetch(`${baseUrl}/relay/health`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    })).json();
    assert.ok(healthAfter.heartbeats.local);
    assert.ok(healthAfter.heartbeats.muse);
  } finally {
    await server.stop();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
