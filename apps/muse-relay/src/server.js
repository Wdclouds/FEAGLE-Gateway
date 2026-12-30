import http from 'node:http';
import { keyFingerprint, verifyApiKeyRequest } from './hmac.js';

const MAX_MEDIA_BYTES = 10 * 1024 * 1024; // 10MB 单文件上限
const MAX_REQUEST_BYTES = 16 * 1024 * 1024; // 允许 10MB 密文 base64 膨胀（~13.4MB + JSON 开销）
const DEFAULT_LONG_POLL_SEC = 25;
const MAX_LONG_POLL_SEC = 30;

function logAccess({ direction, bytes, auth }) {
  // 严格安全红线：只记录时间、方向、字节数、验签结果，绝不记录任何密文或业务载荷
  const ts = new Date().toISOString();
  console.log(`[${ts}] [MuseRelay] dir=${direction} bytes=${bytes} auth=${auth}`);
}

export class MuseRelayServer {
  constructor({
    store,
    apiKey,
    hmacKeyHex,
    host = '127.0.0.1',
    port = 6200,
    startedAt = Date.now(),
  }) {
    const resolvedKey = String(apiKey || hmacKeyHex || '').trim();
    if (resolvedKey.length < 32) {
      throw new Error('RELAY_API_KEY must be at least 32 characters');
    }
    this.store = store;
    this.apiKey = resolvedKey;
    this.host = host;
    this.port = port;
    this.startedAt = startedAt;
    this.server = null;
    this.waiters = {
      inbox: new Set(),
      outbox: new Set(),
    };
  }

  start() {
    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
    });
    return new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.port, this.host, () => {
        this.server.off('error', reject);
        const addr = this.server.address();
        console.log(`[MuseRelay] listening on http://${this.host}:${addr.port} (api_key_fp=${keyFingerprint(this.apiKey)})`);
        resolve(addr);
      });
    });
  }

  async stop() {
    for (const dir of ['inbox', 'outbox']) {
      for (const wake of this.waiters[dir]) wake();
      this.waiters[dir].clear();
    }
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise((r) => {
        srv.close(() => r());
        srv.closeAllConnections?.();
      });
    }
  }

  getPort() {
    return this.server?.address()?.port || this.port;
  }

  notifyWaiters(direction) {
    const set = this.waiters[direction];
    if (!set || set.size === 0) return;
    for (const wake of Array.from(set)) {
      wake();
    }
  }

  readRawBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      req.on('data', (chunk) => {
        total += chunk.length;
        if (total > MAX_REQUEST_BYTES) {
          const err = new Error('Request payload exceeds 16MB limit');
          err.statusCode = 413;
          req.destroy();
          reject(err);
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  async handleRequest(req, res) {
    const json = (code, body) => {
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
      });
      res.end(JSON.stringify(body));
    };

    const url = new URL(req.url || '/', 'http://localhost');
    const pathWithQuery = url.pathname + url.search;

    let rawBody;
    try {
      rawBody = await this.readRawBody(req);
    } catch (err) {
      logAccess({ direction: url.pathname, bytes: 0, auth: 'PAYLOAD_TOO_LARGE' });
      return json(err.statusCode || 413, { ok: false, error: 'payload_too_large' });
    }

    const auth = verifyApiKeyRequest({
      expectedApiKey: this.apiKey,
      authHeader: req.headers.authorization,
      xRelayKeyHeader: req.headers['x-relay-key'],
    });

    logAccess({
      direction: `${req.method} ${url.pathname}`,
      bytes: rawBody.length,
      auth: auth.ok ? 'OK' : `FAIL:${auth.reason}`,
    });

    if (!auth.ok) {
      return json(401, { ok: false, error: auth.reason });
    }

    let clientRole = String(req.headers['x-relay-client'] || '').toLowerCase();
    if (clientRole !== 'local' && clientRole !== 'muse') {
      if (
        url.pathname === '/relay/inbox/pull'
        || url.pathname === '/relay/inbox/ack'
        || url.pathname === '/relay/outbox/push'
      ) {
        clientRole = 'muse';
      } else if (
        url.pathname === '/relay/inbox/push'
        || url.pathname === '/relay/outbox/pull'
        || url.pathname === '/relay/outbox/ack'
      ) {
        clientRole = 'local';
      }
    }
    if (clientRole === 'local' || clientRole === 'muse') {
      this.store.touchHeartbeat(clientRole);
    }

    // 1. GET /relay/health
    if (req.method === 'GET' && url.pathname === '/relay/health') {
      const h = this.store.health();
      return json(200, {
        ok: true,
        service: 'feagle-muse-relay',
        auth_mode: 'bearer_api_key',
        uptime_s: Math.round((Date.now() - this.startedAt) / 1000),
        api_key_fingerprint: keyFingerprint(this.apiKey),
        ...h,
      });
    }

    // 2. POST /relay/inbox/push & /relay/outbox/push
    if (req.method === 'POST' && (url.pathname === '/relay/inbox/push' || url.pathname === '/relay/outbox/push')) {
      const direction = url.pathname.includes('/inbox/') ? 'inbox' : 'outbox';
      let body;
      try {
        body = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return json(400, { ok: false, error: 'invalid_json' });
      }
      const env = body?.envelope;
      const messageId = String(body?.message_id || env?.message_id || '').trim();
      if (!messageId || !env || !env.nonce || !env.ciphertext || !env.tag) {
        return json(400, { ok: false, error: 'invalid_encrypted_envelope' });
      }
      const mediaBlobs = Array.isArray(body.media_blobs) ? body.media_blobs : [];
      for (const blob of mediaBlobs) {
        const sizeBytes = Number(blob?.size_bytes || 0);
        const estBytes = blob?.ciphertext ? Math.ceil((String(blob.ciphertext).length * 3) / 4) : 0;
        if (sizeBytes > MAX_MEDIA_BYTES || estBytes > MAX_MEDIA_BYTES + 1024) {
          return json(413, { ok: false, error: 'media_blob_exceeds_10mb' });
        }
      }

      const result = this.store.push(direction, {
        messageId,
        envelope: env,
        mediaBlobs,
        byteSize: rawBody.length,
      });
      if (result.inserted) {
        this.notifyWaiters(direction);
      }
      return json(200, { ok: true, ...result });
    }

    // 3. GET /relay/inbox/pull & /relay/outbox/pull (长轮询 hold 25s)
    if (req.method === 'GET' && (url.pathname === '/relay/inbox/pull' || url.pathname === '/relay/outbox/pull')) {
      const direction = url.pathname.includes('/inbox/') ? 'inbox' : 'outbox';
      const limit = Math.max(1, Math.min(50, Number(url.searchParams.get('limit') || 20)));
      const waitSecRaw = url.searchParams.has('wait')
        ? Number(url.searchParams.get('wait'))
        : DEFAULT_LONG_POLL_SEC;
      const waitMs = Math.max(0, Math.min(MAX_LONG_POLL_SEC, Number.isFinite(waitSecRaw) ? waitSecRaw : DEFAULT_LONG_POLL_SEC)) * 1000;

      let items = this.store.pull(direction, limit);
      if (items.length === 0 && waitMs > 0) {
        await new Promise((resolve) => {
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            this.waiters[direction].delete(finish);
            req.off('close', finish);
            resolve();
          };
          const timer = setTimeout(finish, waitMs);
          timer.unref?.();
          this.waiters[direction].add(finish);
          req.on('close', finish);
        });
        items = this.store.pull(direction, limit);
      }
      return json(200, { ok: true, direction, items });
    }

    // 4. POST /relay/inbox/ack & /relay/outbox/ack
    if (req.method === 'POST' && (url.pathname === '/relay/inbox/ack' || url.pathname === '/relay/outbox/ack')) {
      const direction = url.pathname.includes('/inbox/') ? 'inbox' : 'outbox';
      let body;
      try {
        body = JSON.parse(rawBody.toString('utf8'));
      } catch {
        return json(400, { ok: false, error: 'invalid_json' });
      }
      const ids = body?.message_ids || (body?.message_id ? [body.message_id] : []);
      if (!Array.isArray(ids) || ids.length === 0) {
        return json(400, { ok: false, error: 'message_id_required' });
      }
      const resAck = this.store.ack(direction, ids);
      return json(200, { ok: true, direction, ...resAck });
    }

    return json(404, { ok: false, error: 'not_found' });
  }
}
