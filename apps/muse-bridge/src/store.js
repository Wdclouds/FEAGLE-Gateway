import { mkdirSync, writeFileSync, copyFileSync, existsSync } from 'node:fs';
import { dirname, extname, join, basename } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { redactText } from './redact.js';

export class MuseStore {
  constructor({ dbPath, mediaRoot }) {
    this.dbPath = dbPath;
    this.mediaRoot = mediaRoot;
    mkdirSync(dirname(dbPath), { recursive: true });
    mkdirSync(join(mediaRoot, 'images'), { recursive: true });
    mkdirSync(join(mediaRoot, 'files'), { recursive: true });
    mkdirSync(join(mediaRoot, 'voice'), { recursive: true });

    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS inbox_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id TEXT NOT NULL UNIQUE,
        chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL CHECK(chat_type IN ('private', 'group')),
        sender_id TEXT NOT NULL,
        sender_name TEXT NOT NULL DEFAULT '',
        message_type TEXT NOT NULL DEFAULT 'text',
        text TEXT NOT NULL DEFAULT '',
        media_paths TEXT NOT NULL DEFAULT '[]',
        reply_to_id TEXT,
        raw_message_id TEXT,
        is_at_bot INTEGER NOT NULL DEFAULT 0,
        command_tier TEXT NOT NULL DEFAULT 'query',
        status TEXT NOT NULL DEFAULT 'pending',
        claimed_by TEXT,
        claimed_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_inbox_status ON inbox_events(status, id ASC);

      CREATE TABLE IF NOT EXISTS outbox_replies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT NOT NULL,
        chat_type TEXT NOT NULL CHECK(chat_type IN ('private', 'group')),
        reply_to_message_id TEXT,
        text TEXT NOT NULL DEFAULT '',
        image_path TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        error TEXT,
        created_at TEXT NOT NULL,
        sent_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox_replies(status, id ASC);

      CREATE TABLE IF NOT EXISTS pending_confirmations (
        confirm_code TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        chat_id TEXT NOT NULL,
        sender_id TEXT NOT NULL,
        action_summary TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS audit_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        level TEXT NOT NULL,
        category TEXT NOT NULL,
        chat_id TEXT,
        sender_id TEXT,
        summary TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    this.ensureColumn('inbox_events', 'relay_pushed_at', 'TEXT');
    this.ensureColumn('outbox_replies', 'relay_message_id', 'TEXT');
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_relay_msg
      ON outbox_replies(relay_message_id)
      WHERE relay_message_id IS NOT NULL;
    `);
  }

  ensureColumn(table, column, definition) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  audit(level, category, { chatId = '', senderId = '', summary = '' } = {}) {
    this.db.prepare(`
      INSERT INTO audit_logs (level, category, chat_id, sender_id, summary, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(
      String(level || 'INFO'),
      String(category || 'general'),
      String(chatId || ''),
      String(senderId || ''),
      redactText(summary).slice(0, 1000),
      new Date().toISOString(),
    );
  }

  persistMedia(kind, { base64 = '', localPath = '', filename = '' } = {}) {
    const subDir = kind === 'image' ? 'images' : (kind === 'voice' ? 'voice' : 'files');
    const defaultExt = kind === 'image' ? '.jpg' : (kind === 'voice' ? '.silk' : '.bin');
    const safeName = filename ? basename(filename).replace(/[^A-Za-z0-9._-]/g, '_') : '';
    const ext = extname(safeName || localPath || '') || defaultExt;
    const outName = `${Date.now()}_${randomUUID().slice(0, 8)}${safeName ? `_${safeName}` : ext}`;
    const dest = join(this.mediaRoot, subDir, outName);

    if (base64) {
      const cleanB64 = base64.replace(/^base64:\/\//i, '');
      writeFileSync(dest, Buffer.from(cleanB64, 'base64'));
      return dest;
    }
    if (localPath && existsSync(localPath)) {
      copyFileSync(localPath, dest);
      return dest;
    }
    return null;
  }

  insertInboxEvent({
    eventId = randomUUID(),
    chatId,
    chatType,
    senderId,
    senderName = '',
    messageType = 'text',
    text = '',
    mediaPaths = [],
    replyToId = null,
    rawMessageId = null,
    isAtBot = false,
    commandTier = 'query',
    status = 'pending',
  }) {
    const createdAt = new Date().toISOString();
    const res = this.db.prepare(`
      INSERT INTO inbox_events (
        event_id, chat_id, chat_type, sender_id, sender_name,
        message_type, text, media_paths, reply_to_id, raw_message_id,
        is_at_bot, command_tier, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      eventId,
      String(chatId),
      chatType,
      String(senderId),
      String(senderName || ''),
      messageType,
      String(text || ''),
      JSON.stringify(mediaPaths || []),
      replyToId ? String(replyToId) : null,
      rawMessageId ? String(rawMessageId) : null,
      isAtBot ? 1 : 0,
      commandTier,
      status,
      createdAt,
    );
    return {
      id: Number(res.lastInsertRowid),
      eventId,
      chatId: String(chatId),
      chatType,
      senderId: String(senderId),
      senderName: String(senderName || ''),
      messageType,
      text: String(text || ''),
      mediaPaths: mediaPaths || [],
      replyToId: replyToId ? String(replyToId) : null,
      rawMessageId: rawMessageId ? String(rawMessageId) : null,
      isAtBot: Boolean(isAtBot),
      commandTier,
      status,
      createdAt,
    };
  }

  claimNextPending(workerId = 'muse-hook') {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(`
        SELECT * FROM inbox_events
        WHERE status = 'pending'
        ORDER BY id ASC
        LIMIT 1
      `).get();
      if (!row) {
        this.db.exec('COMMIT');
        return null;
      }
      const now = new Date().toISOString();
      this.db.prepare(`
        UPDATE inbox_events
        SET status = 'claimed', claimed_by = ?, claimed_at = ?
        WHERE id = ?
      `).run(String(workerId), now, row.id);
      this.db.exec('COMMIT');
      return this.formatInboxRow({ ...row, status: 'claimed', claimed_by: workerId, claimed_at: now });
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  completeInboxEvent(idOrEventId, status = 'done') {
    this.db.prepare(`
      UPDATE inbox_events SET status = ? WHERE id = ? OR event_id = ?
    `).run(status, Number(idOrEventId) || -1, String(idOrEventId));
  }

  listInboxEvents({ status = null, limit = 50 } = {}) {
    const rows = status
      ? this.db.prepare('SELECT * FROM inbox_events WHERE status = ? ORDER BY id DESC LIMIT ?').all(status, limit)
      : this.db.prepare('SELECT * FROM inbox_events ORDER BY id DESC LIMIT ?').all(limit);
    return rows.map((r) => this.formatInboxRow(r));
  }

  formatInboxRow(row) {
    return {
      id: row.id,
      eventId: row.event_id,
      chatId: row.chat_id,
      chatType: row.chat_type,
      senderId: row.sender_id,
      senderName: row.sender_name,
      messageType: row.message_type,
      text: row.text,
      mediaPaths: JSON.parse(row.media_paths || '[]'),
      replyToId: row.reply_to_id,
      rawMessageId: row.raw_message_id,
      isAtBot: row.is_at_bot === 1,
      commandTier: row.command_tier,
      status: row.status,
      claimedBy: row.claimed_by,
      claimedAt: row.claimed_at,
      createdAt: row.created_at,
    };
  }

  createConfirmation({ confirmCode, eventId, chatId, senderId, actionSummary, ttlMs = 120_000 }) {
    const now = Date.now();
    this.db.prepare(`
      INSERT OR REPLACE INTO pending_confirmations (
        confirm_code, event_id, chat_id, sender_id, action_summary, status, expires_at, created_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
    `).run(
      confirmCode,
      eventId,
      String(chatId),
      String(senderId),
      redactText(actionSummary).slice(0, 300),
      now + ttlMs,
      new Date(now).toISOString(),
    );
  }

  resolveConfirmation(senderId, { decision, code = null }) {
    const now = Date.now();
    const row = code
      ? this.db.prepare(`
          SELECT * FROM pending_confirmations
          WHERE confirm_code = ? AND sender_id = ? AND status = 'pending'
        `).get(code, String(senderId))
      : this.db.prepare(`
          SELECT * FROM pending_confirmations
          WHERE sender_id = ? AND status = 'pending'
          ORDER BY expires_at DESC LIMIT 1
        `).get(String(senderId));

    if (!row) return null;
    if (row.expires_at < now) {
      this.db.prepare("UPDATE pending_confirmations SET status = 'expired' WHERE confirm_code = ?")
        .run(row.confirm_code);
      this.completeInboxEvent(row.event_id, 'rejected');
      return { expired: true, confirmCode: row.confirm_code, eventId: row.event_id };
    }

    const nextConfirmStatus = decision === 'approve' ? 'approved' : 'denied';
    const nextInboxStatus = decision === 'approve' ? 'pending' : 'rejected';
    this.db.prepare('UPDATE pending_confirmations SET status = ? WHERE confirm_code = ?')
      .run(nextConfirmStatus, row.confirm_code);
    this.completeInboxEvent(row.event_id, nextInboxStatus);
    return {
      expired: false,
      decision,
      confirmCode: row.confirm_code,
      eventId: row.event_id,
      actionSummary: row.action_summary,
    };
  }

  listUnpushedInbox(limit = 20) {
    const rows = this.db.prepare(`
      SELECT * FROM inbox_events
      WHERE status = 'pending' AND relay_pushed_at IS NULL
      ORDER BY id ASC
      LIMIT ?
    `).all(limit);
    return rows.map((r) => this.formatInboxRow(r));
  }

  markInboxRelayPushed(id) {
    this.db.prepare('UPDATE inbox_events SET relay_pushed_at = ? WHERE id = ?')
      .run(new Date().toISOString(), id);
  }

  enqueueReplyIdempotent({ relayMessageId = null, chatId, chatType = 'private', replyToMessageId = null, text = '', imagePath = null }) {
    if (relayMessageId) {
      const existing = this.db.prepare('SELECT id FROM outbox_replies WHERE relay_message_id = ?').get(String(relayMessageId));
      if (existing) return { id: existing.id, duplicate: true };
    }
    const res = this.db.prepare(`
      INSERT INTO outbox_replies (relay_message_id, chat_id, chat_type, reply_to_message_id, text, image_path, status, created_at)
      VALUES (?, ?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      relayMessageId ? String(relayMessageId) : null,
      String(chatId),
      chatType,
      replyToMessageId ? String(replyToMessageId) : null,
      String(text || ''),
      imagePath ? String(imagePath) : null,
      new Date().toISOString(),
    );
    return { id: Number(res.lastInsertRowid), duplicate: false };
  }

  enqueueReply({ chatId, chatType = 'private', replyToMessageId = null, text = '', imagePath = null }) {
    const res = this.db.prepare(`
      INSERT INTO outbox_replies (chat_id, chat_type, reply_to_message_id, text, image_path, status, created_at)
      VALUES (?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      String(chatId),
      chatType,
      replyToMessageId ? String(replyToMessageId) : null,
      String(text || ''),
      imagePath ? String(imagePath) : null,
      new Date().toISOString(),
    );
    return Number(res.lastInsertRowid);
  }

  listPendingReplies(limit = 20) {
    return this.db.prepare(`
      SELECT * FROM outbox_replies WHERE status = 'pending' ORDER BY id ASC LIMIT ?
    `).all(limit);
  }

  markReplyStatus(id, status, error = null) {
    this.db.prepare(`
      UPDATE outbox_replies
      SET status = ?, error = ?, sent_at = CASE WHEN ? = 'sent' THEN ? ELSE sent_at END
      WHERE id = ?
    `).run(status, error ? redactText(error).slice(0, 500) : null, status, new Date().toISOString(), id);
  }

  stats() {
    const inbox = this.db.prepare('SELECT status, COUNT(*) as n FROM inbox_events GROUP BY status').all();
    const outbox = this.db.prepare('SELECT status, COUNT(*) as n FROM outbox_replies GROUP BY status').all();
    const audits = this.db.prepare('SELECT COUNT(*) as n FROM audit_logs').get();
    return {
      inbox: Object.fromEntries(inbox.map((r) => [r.status, r.n])),
      outbox: Object.fromEntries(outbox.map((r) => [r.status, r.n])),
      auditCount: audits?.n || 0,
    };
  }

  listAuditLogs(limit = 30) {
    return this.db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?').all(limit);
  }

  close() {
    this.db.close();
  }
}
