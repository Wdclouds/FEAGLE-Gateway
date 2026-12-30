import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * 零知识密文队列存储：
 * - 仅保存客户端提交的 AES-256-GCM 密文信封与密文媒体 blob
 * - 按 (direction, message_id) 唯一约束实现至少一次投递 + 幂等去重
 */
export class RelayStore {
  constructor(dbPath) {
    this.dbPath = dbPath;
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS relay_queue (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        direction TEXT NOT NULL CHECK(direction IN ('inbox', 'outbox')),
        message_id TEXT NOT NULL,
        envelope_json TEXT NOT NULL,
        media_blobs_json TEXT NOT NULL DEFAULT '[]',
        byte_size INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'acked')),
        created_at INTEGER NOT NULL,
        acked_at INTEGER,
        UNIQUE(direction, message_id)
      );
      CREATE INDEX IF NOT EXISTS idx_relay_pending ON relay_queue(direction, status, id ASC);

      CREATE TABLE IF NOT EXISTS relay_heartbeats (
        client_role TEXT PRIMARY KEY,
        last_seen_at INTEGER NOT NULL
      );
    `);
  }

  touchHeartbeat(clientRole) {
    const role = clientRole === 'muse' ? 'muse' : 'local';
    this.db.prepare(`
      INSERT INTO relay_heartbeats (client_role, last_seen_at)
      VALUES (?, ?)
      ON CONFLICT(client_role) DO UPDATE SET last_seen_at = excluded.last_seen_at
    `).run(role, Date.now());
  }

  push(direction, { messageId, envelope, mediaBlobs = [], byteSize = 0 }) {
    const now = Date.now();
    const res = this.db.prepare(`
      INSERT OR IGNORE INTO relay_queue (
        direction, message_id, envelope_json, media_blobs_json, byte_size, status, created_at
      ) VALUES (?, ?, ?, ?, ?, 'pending', ?)
    `).run(
      direction,
      String(messageId),
      JSON.stringify(envelope),
      JSON.stringify(mediaBlobs || []),
      Number(byteSize || 0),
      now,
    );
    return {
      inserted: res.changes > 0,
      duplicate: res.changes === 0,
      messageId: String(messageId),
    };
  }

  pull(direction, limit = 20) {
    const rows = this.db.prepare(`
      SELECT id, message_id, envelope_json, media_blobs_json, created_at
      FROM relay_queue
      WHERE direction = ? AND status = 'pending'
      ORDER BY id ASC
      LIMIT ?
    `).all(direction, Math.max(1, Math.min(50, Number(limit) || 20)));

    return rows.map((r) => ({
      seq: r.id,
      message_id: r.message_id,
      envelope: JSON.parse(r.envelope_json),
      media_blobs: JSON.parse(r.media_blobs_json || '[]'),
      queued_at: r.created_at,
    }));
  }

  ack(direction, messageIds = []) {
    const ids = (Array.isArray(messageIds) ? messageIds : [messageIds])
      .map((x) => String(x || '').trim())
      .filter(Boolean);
    if (!ids.length) return { acked: 0 };
    const now = Date.now();
    const stmt = this.db.prepare(`
      UPDATE relay_queue
      SET status = 'acked', acked_at = COALESCE(acked_at, ?)
      WHERE direction = ? AND message_id = ?
    `);
    let acked = 0;
    for (const id of ids) {
      const r = stmt.run(now, direction, id);
      acked += r.changes;
    }
    return { acked, count: ids.length };
  }

  health() {
    const counts = this.db.prepare(`
      SELECT direction, status, COUNT(*) AS n
      FROM relay_queue
      GROUP BY direction, status
    `).all();
    const depth = { inboxPending: 0, inboxAcked: 0, outboxPending: 0, outboxAcked: 0 };
    for (const row of counts) {
      if (row.direction === 'inbox' && row.status === 'pending') depth.inboxPending = row.n;
      if (row.direction === 'inbox' && row.status === 'acked') depth.inboxAcked = row.n;
      if (row.direction === 'outbox' && row.status === 'pending') depth.outboxPending = row.n;
      if (row.direction === 'outbox' && row.status === 'acked') depth.outboxAcked = row.n;
    }
    const hbRows = this.db.prepare('SELECT client_role, last_seen_at FROM relay_heartbeats').all();
    const heartbeats = {};
    for (const r of hbRows) {
      heartbeats[r.client_role] = new Date(r.last_seen_at).toISOString();
    }
    return { depth, heartbeats };
  }

  close() {
    this.db.close();
  }
}
