import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, basename } from 'node:path';
import {
  decryptHybridPayload,
  decryptMediaWithSessionKey,
  encryptHybridPayload,
  encryptMediaWithSessionKey,
  keyFingerprint,
} from './crypto.js';
import { safeLog } from './redact.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function mimeFromExt(filePath) {
  const ext = extname(filePath || '').toLowerCase();
  if (ext === '.png') return 'image/png';
  if (ext === '.gif') return 'image/gif';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

export class MuseRelayClient {
  constructor({
    relayUrl,
    relayApiKey,
    getMusePublicKeyPem,
    localRsaPrivateKeyPem = '',
    localX25519PrivateKeyPem = '',
    store,
    statusPath,
    onOutboxEnqueued = () => {},
    longPollWaitSec = 25,
    pushIntervalMs = 500,
    onAlert = null,
  }) {
    this.relayUrl = String(relayUrl || '').replace(/\/+$/, '');
    this.relayApiKey = String(relayApiKey || '').trim();
    this.getMusePublicKeyPem = typeof getMusePublicKeyPem === 'function'
      ? getMusePublicKeyPem
      : () => String(getMusePublicKeyPem || '');
    this.localRsaPrivateKeyPem = String(localRsaPrivateKeyPem || '');
    this.localX25519PrivateKeyPem = String(localX25519PrivateKeyPem || '');
    this.store = store;
    this.statusPath = statusPath;
    this.onOutboxEnqueued = onOutboxEnqueued;
    this.longPollWaitSec = longPollWaitSec;
    this.pushIntervalMs = pushIntervalMs;
    this.onAlert = onAlert;

    this.running = false;
    this.pushing = false;
    this.pushTimer = null;
    this.abortController = null;
    this.consecutiveFailures = 0;
    this.disconnectedAlertSent = false;
    this.missingPubKeyLogged = false;
    this.state = {
      enabled: Boolean(this.relayUrl),
      relayUrl: this.relayUrl,
      connected: false,
      lastPollOkAt: null,
      lastPushOkAt: null,
      lastError: null,
      queueDepth: { inboxPending: 0, outboxPending: 0 },
      relayApiKeyFingerprint: keyFingerprint(this.relayApiKey),
      musePubKeyConfigured: Boolean(this.getMusePublicKeyPem()),
      updatedAt: new Date().toISOString(),
    };
  }

  writeStatus() {
    if (!this.statusPath) return;
    try {
      mkdirSync(dirname(this.statusPath), { recursive: true });
      this.state.musePubKeyConfigured = Boolean(this.getMusePublicKeyPem());
      this.state.updatedAt = new Date().toISOString();
      writeFileSync(this.statusPath, JSON.stringify(this.state, null, 2), 'utf8');
    } catch {
      // ignore
    }
  }

  markHealthy(kind = 'poll') {
    const wasDown = this.disconnectedAlertSent;
    this.consecutiveFailures = 0;
    this.state.connected = true;
    this.state.lastError = null;
    const nowIso = new Date().toISOString();
    if (kind === 'poll') this.state.lastPollOkAt = nowIso;
    if (kind === 'push') this.state.lastPushOkAt = nowIso;
    this.writeStatus();

    if (wasDown) {
      this.disconnectedAlertSent = false;
      this.store.audit('INFO', 'relay_recovered', {
        summary: `Relay connectivity recovered (${this.relayUrl})`,
      });
      safeLog('INFO', `Relay recovered: ${this.relayUrl}`);
      this.onAlert?.({ type: 'relay_recovered', relayUrl: this.relayUrl });
    }
  }

  markUnhealthy(errMessage) {
    this.consecutiveFailures += 1;
    this.state.connected = false;
    this.state.lastError = String(errMessage || 'unknown_error').slice(0, 200);
    this.writeStatus();

    if (!this.disconnectedAlertSent) {
      this.disconnectedAlertSent = true;
      this.store.audit('WARN', 'relay_disconnected', {
        summary: `Relay unreachable (${this.relayUrl}): ${this.state.lastError}`,
      });
      safeLog('WARN', `Relay unreachable: ${this.state.lastError}`);
      this.onAlert?.({ type: 'relay_disconnected', relayUrl: this.relayUrl, error: this.state.lastError });
    }
  }

  async authedFetch(method, pathWithQuery, bodyObj = null, { timeoutMs = 35_000, signal = null } = {}) {
    const bodyBuffer = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : Buffer.alloc(0);
    const headers = {
      Authorization: `Bearer ${this.relayApiKey}`,
      'X-Relay-Client': 'local',
    };
    if (bodyObj !== null) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
    }

    const signals = [AbortSignal.timeout(timeoutMs)];
    if (signal) signals.push(signal);

    const res = await fetch(`${this.relayUrl}${pathWithQuery}`, {
      method,
      headers,
      body: bodyObj !== null ? bodyBuffer : undefined,
      signal: AbortSignal.any(signals),
    });

    const text = await res.text();
    let parsed = null;
    try { parsed = JSON.parse(text); } catch {}
    if (!res.ok) {
      const err = new Error(parsed?.error || `Relay HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return parsed;
  }

  async pushInboxOnce() {
    if (this.pushing || !this.relayUrl) return 0;
    const musePubPem = String(this.getMusePublicKeyPem() || '').trim();
    if (!musePubPem) {
      if (!this.missingPubKeyLogged) {
        this.missingPubKeyLogged = true;
        safeLog('WARN', 'Muse public key not configured yet; inbox events stay queued locally until set-pubkey.');
      }
      return 0;
    }
    this.missingPubKeyLogged = false;

    this.pushing = true;
    let pushedCount = 0;
    try {
      const events = this.store.listUnpushedInbox(20);
      for (const evt of events) {
        const messageId = evt.rawMessageId ? `wx_${evt.rawMessageId}_${evt.id}` : evt.eventId;
        const ts = Date.now();
        const plaintext = {
          raw_message_id: evt.rawMessageId,
          event_id: evt.eventId,
          chat_id: evt.chatId,
          chat_type: evt.chatType,
          sender_id: evt.senderId,
          sender_name: evt.senderName,
          reply_to_id: evt.replyToId,
          media_paths: evt.mediaPaths,
          is_at_bot: evt.isAtBot,
          readonly: evt.chatType === 'group',
          text: evt.text,
          timestamp: Date.parse(evt.createdAt) || ts,
        };

        const { envelope, sessionKey } = encryptHybridPayload({
          recipientPublicKeyPem: musePubPem,
          messageId,
          direction: 'inbox',
          timestamp: ts,
          plaintextObj: plaintext,
        });

        const mediaBlobs = [];
        for (const mp of evt.mediaPaths || []) {
          if (!existsSync(mp)) continue;
          const buf = readFileSync(mp);
          try {
            const blob = encryptMediaWithSessionKey({
              sessionKey,
              messageId,
              direction: 'inbox',
              timestamp: ts,
              buffer: buf,
              mimeType: mimeFromExt(mp),
              filename: basename(mp),
            });
            mediaBlobs.push(blob);
          } catch (mediaErr) {
            this.store.audit('WARN', 'media_blob_rejected', {
              chatId: evt.chatId,
              senderId: evt.senderId,
              summary: `Media skipped for relay push (${basename(mp)}): ${mediaErr.message}`,
            });
          }
        }

        await this.authedFetch('POST', '/relay/inbox/push', {
          message_id: messageId,
          envelope,
          media_blobs: mediaBlobs,
        });
        this.store.markInboxRelayPushed(evt.id);
        pushedCount += 1;
        this.markHealthy('push');
      }
      return pushedCount;
    } catch (err) {
      this.markUnhealthy(err.message);
      return pushedCount;
    } finally {
      this.pushing = false;
    }
  }

  async pullOutboxOnce({ waitSec = this.longPollWaitSec } = {}) {
    if (!this.relayUrl) return 0;
    const pathWithQuery = `/relay/outbox/pull?wait=${waitSec}&limit=20`;
    const data = await this.authedFetch('GET', pathWithQuery, null, {
      timeoutMs: (waitSec + 10) * 1000,
      signal: this.abortController?.signal,
    });
    this.markHealthy('poll');

    const items = Array.isArray(data?.items) ? data.items : [];
    const ackIds = [];

    for (const item of items) {
      const relayMsgId = String(item.message_id || '');
      try {
        const { payload: reply, sessionKey } = decryptHybridPayload({
          rsaPrivateKeyPem: this.localRsaPrivateKeyPem,
          x25519PrivateKeyPem: this.localX25519PrivateKeyPem,
          envelope: item.envelope,
          expectedDirection: 'outbox',
        });

        let imagePath = null;
        const blobs = Array.isArray(item.media_blobs) ? item.media_blobs : [];
        if (blobs.length > 0) {
          const decoded = decryptMediaWithSessionKey({
            sessionKey,
            blob: blobs[0],
            expectedDirection: 'outbox',
          });
          imagePath = this.store.persistMedia('image', {
            base64: decoded.buffer.toString('base64'),
            filename: decoded.filename,
          });
        }

        const enq = this.store.enqueueReplyIdempotent({
          relayMessageId: relayMsgId,
          chatId: reply.chat_id || reply.chatId,
          chatType: reply.chat_type || reply.chatType || 'private',
          replyToMessageId: reply.reply_to_message_id || reply.replyToMessageId || null,
          text: reply.text || '',
          imagePath,
        });

        if (!enq.duplicate) {
          this.onOutboxEnqueued();
        }
        ackIds.push(relayMsgId);
      } catch (err) {
        this.store.audit('ERROR', 'relay_outbox_decrypt_failed', {
          summary: `Failed to decrypt outbox item ${relayMsgId}: ${err.message}`,
        });
        safeLog('ERROR', `Outbox decrypt failed for ${relayMsgId}: ${err.message}`);
      }
    }

    if (ackIds.length > 0) {
      await this.authedFetch('POST', '/relay/outbox/ack', { message_ids: ackIds });
    }
    return ackIds.length;
  }

  start() {
    if (!this.relayUrl || this.running) return;
    this.running = true;
    this.abortController = new AbortController();
    this.writeStatus();

    this.pushTimer = setInterval(() => {
      void this.pushInboxOnce();
    }, this.pushIntervalMs);
    this.pushTimer.unref?.();

    void this.pollLoop();
    safeLog('INFO', `Relay client started -> ${this.relayUrl} (api_key_fp=${this.state.relayApiKeyFingerprint})`);
  }

  async pollLoop() {
    while (this.running) {
      try {
        await this.pullOutboxOnce({ waitSec: this.longPollWaitSec });
      } catch (err) {
        if (!this.running) break;
        this.markUnhealthy(err.message);
        const backoffMs = Math.min(15_000, 1000 * (2 ** Math.min(this.consecutiveFailures - 1, 4)));
        await sleep(backoffMs);
      }
    }
  }

  notifyNewInbox() {
    if (this.running) {
      void this.pushInboxOnce();
    }
  }

  stop() {
    this.running = false;
    if (this.pushTimer) clearInterval(this.pushTimer);
    this.pushTimer = null;
    try { this.abortController?.abort(); } catch {}
    this.abortController = null;
  }
}
