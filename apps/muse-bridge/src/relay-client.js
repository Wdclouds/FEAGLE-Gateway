import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, extname, basename, join } from 'node:path';
import {
  decryptMediaBlob,
  decryptPayload,
  encryptMediaBlob,
  encryptPayload,
  keyFingerprint,
  signRelayRequest,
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
    e2eePskHex,
    hmacKeyHex,
    store,
    statusPath,
    onOutboxEnqueued = () => {},
    longPollWaitSec = 25,
    pushIntervalMs = 500,
    onAlert = null,
  }) {
    this.relayUrl = String(relayUrl || '').replace(/\/+$/, '');
    this.e2eePskHex = String(e2eePskHex || '').trim();
    this.hmacKeyHex = String(hmacKeyHex || '').trim();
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
    this.state = {
      enabled: Boolean(this.relayUrl),
      relayUrl: this.relayUrl,
      connected: false,
      lastPollOkAt: null,
      lastPushOkAt: null,
      lastError: null,
      queueDepth: { inboxPending: 0, outboxPending: 0 },
      e2eeFingerprint: keyFingerprint(this.e2eePskHex),
      hmacFingerprint: keyFingerprint(this.hmacKeyHex),
      updatedAt: new Date().toISOString(),
    };
  }

  writeStatus() {
    if (!this.statusPath) return;
    try {
      mkdirSync(dirname(this.statusPath), { recursive: true });
      this.state.updatedAt = new Date().toISOString();
      writeFileSync(this.statusPath, JSON.stringify(this.state, null, 2), 'utf8');
    } catch {
      // ignore status write failure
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

  async signedFetch(method, pathWithQuery, bodyObj = null, { timeoutMs = 35_000, signal = null } = {}) {
    const bodyBuffer = bodyObj !== null ? Buffer.from(JSON.stringify(bodyObj), 'utf8') : Buffer.alloc(0);
    const { timestamp, signature } = signRelayRequest({
      hmacKeyHex: this.hmacKeyHex,
      method,
      pathWithQuery,
      bodyBuffer,
    });
    const headers = {
      'X-Relay-Timestamp': timestamp,
      'X-Relay-Client': 'local',
      'X-Relay-Signature': signature,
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

  async checkHealth() {
    const data = await this.signedFetch('GET', '/relay/health', null, { timeoutMs: 5000 });
    if (data?.depth) {
      this.state.queueDepth = {
        inboxPending: data.depth.inboxPending || 0,
        outboxPending: data.depth.outboxPending || 0,
      };
    }
    this.markHealthy('poll');
    return data;
  }

  async pushInboxOnce() {
    if (this.pushing || !this.relayUrl) return 0;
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

        const envelope = encryptPayload({
          pskHex: this.e2eePskHex,
          messageId,
          direction: 'inbox',
          timestamp: ts,
          plaintextObj: plaintext,
        });

        // 加密图片附件（单文件 <= 10MB，超限明确报错并记录审计，不阻断队列）
        const mediaBlobs = [];
        for (const mp of evt.mediaPaths || []) {
          if (!existsSync(mp)) continue;
          const buf = readFileSync(mp);
          try {
            const blob = encryptMediaBlob({
              pskHex: this.e2eePskHex,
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

        await this.signedFetch('POST', '/relay/inbox/push', {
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
    const data = await this.signedFetch('GET', pathWithQuery, null, {
      timeoutMs: (waitSec + 10) * 1000,
      signal: this.abortController?.signal,
    });
    this.markHealthy('poll');

    const items = Array.isArray(data?.items) ? data.items : [];
    const ackIds = [];

    for (const item of items) {
      const relayMsgId = String(item.message_id || '');
      try {
        const reply = decryptPayload({
          pskHex: this.e2eePskHex,
          envelope: item.envelope,
          expectedDirection: 'outbox',
        });

        let imagePath = null;
        const blobs = Array.isArray(item.media_blobs) ? item.media_blobs : [];
        if (blobs.length > 0) {
          const decoded = decryptMediaBlob({
            pskHex: this.e2eePskHex,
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
      await this.signedFetch('POST', '/relay/outbox/ack', { message_ids: ackIds });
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
    safeLog('INFO', `Relay client started -> ${this.relayUrl} (e2ee_fp=${this.state.e2eeFingerprint}, hmac_fp=${this.state.hmacFingerprint})`);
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
