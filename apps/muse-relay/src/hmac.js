import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

export const REPLAY_WINDOW_MS = 5 * 60 * 1000;

export function sha256Hex(data) {
  return createHash('sha256').update(data || Buffer.alloc(0)).digest('hex');
}

export function keyFingerprint(keyHex) {
  if (!keyHex) return '--';
  return createHash('sha256').update(Buffer.from(String(keyHex), 'hex')).digest('hex').slice(0, 8);
}

/**
 * 中转端仅做 HMAC-SHA256 验签，不持有 E2EE PSK，永不解密载荷。
 */
export function verifyHmacRequest({
  hmacKeyHex,
  method,
  pathWithQuery,
  timestampHeader,
  signatureHeader,
  bodyBuffer = Buffer.alloc(0),
  now = Date.now(),
  maxSkewMs = REPLAY_WINDOW_MS,
}) {
  const key = Buffer.from(String(hmacKeyHex || ''), 'hex');
  if (key.length !== 32) {
    return { ok: false, reason: 'server_key_misconfigured' };
  }
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxSkewMs) {
    return { ok: false, reason: 'timestamp_expired' };
  }
  const canonical = `${String(method).toUpperCase()}\n${pathWithQuery}\n${ts}\n${sha256Hex(bodyBuffer)}`;
  const expected = createHmac('sha256', key).update(canonical).digest('hex');
  const actualBuf = Buffer.from(String(signatureHeader || '').trim(), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: 'invalid_signature' };
  }
  return { ok: true };
}
