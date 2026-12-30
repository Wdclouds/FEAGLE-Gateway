import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';

export const MAX_MEDIA_BLOB_BYTES = 10 * 1024 * 1024; // 10MB 单文件上限
export const REPLAY_WINDOW_MS = 5 * 60 * 1000; // 5 分钟防重放窗口

export function generateKeyHex(bytes = 32) {
  return randomBytes(bytes).toString('hex');
}

/**
 * 返回密钥 SHA-256 指纹前 8 位（仅用于 doctor / 运维核对，绝不暴露密钥本身）
 */
export function keyFingerprint(keyHex) {
  if (!keyHex) return '--';
  return createHash('sha256').update(Buffer.from(String(keyHex), 'hex')).digest('hex').slice(0, 8);
}

export function sha256Hex(data) {
  return createHash('sha256').update(data || Buffer.alloc(0)).digest('hex');
}

/**
 * AES-256-GCM 载荷加密：
 * - 每条消息独立 12 字节随机 nonce
 * - AAD 绑定 message_id + direction + timestamp
 */
export function encryptPayload({
  pskHex,
  messageId,
  direction,
  timestamp = Date.now(),
  plaintextObj,
}) {
  const key = Buffer.from(String(pskHex || ''), 'hex');
  if (key.length !== 32) {
    throw new Error('E2EE PSK must be 32 bytes (64 hex chars)');
  }
  const msgId = String(messageId || '').trim();
  const dir = String(direction || '').trim();
  if (!msgId || !['inbox', 'outbox'].includes(dir)) {
    throw new Error('Invalid messageId or direction for E2EE encryption');
  }
  const ts = Number(timestamp);
  const nonce = randomBytes(12);
  const aad = Buffer.from(`${msgId}|${dir}|${ts}`, 'utf8');
  const plaintext = Buffer.from(JSON.stringify(plaintextObj), 'utf8');

  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    v: 1,
    message_id: msgId,
    direction: dir,
    ts,
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: tag.toString('base64'),
  };
}

/**
 * AES-256-GCM 载荷解密并校验防重放窗口（默认 5 分钟）与 AAD
 */
export function decryptPayload({
  pskHex,
  envelope,
  expectedDirection,
  now = Date.now(),
  maxSkewMs = REPLAY_WINDOW_MS,
}) {
  const key = Buffer.from(String(pskHex || ''), 'hex');
  if (key.length !== 32) {
    throw new Error('E2EE PSK must be 32 bytes (64 hex chars)');
  }
  if (!envelope || envelope.v !== 1) {
    throw new Error('Unsupported E2EE envelope version');
  }
  const msgId = String(envelope.message_id || '');
  const dir = String(envelope.direction || '');
  const ts = Number(envelope.ts || 0);
  if (expectedDirection && dir !== expectedDirection) {
    throw new Error(`Direction mismatch: expected ${expectedDirection}, got ${dir}`);
  }
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxSkewMs) {
    throw new Error('E2EE envelope timestamp outside 5-minute replay window');
  }

  const nonce = Buffer.from(String(envelope.nonce || ''), 'base64');
  const ciphertext = Buffer.from(String(envelope.ciphertext || ''), 'base64');
  const tag = Buffer.from(String(envelope.tag || ''), 'base64');
  const aad = Buffer.from(`${msgId}|${dir}|${ts}`, 'utf8');

  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(plaintext.toString('utf8'));
}

/**
 * 媒体二进制文件 AES-256-GCM 加密（单文件硬上限 10MB）
 */
export function encryptMediaBlob({
  pskHex,
  messageId,
  direction,
  timestamp = Date.now(),
  buffer,
  mimeType = 'image/jpeg',
  filename = 'image.jpg',
}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new Error('Media buffer is empty');
  }
  if (buffer.length > MAX_MEDIA_BLOB_BYTES) {
    const err = new Error(`Media blob exceeds 10MB limit (${buffer.length} bytes)`);
    err.code = 'MEDIA_TOO_LARGE';
    throw err;
  }
  const key = Buffer.from(String(pskHex || ''), 'hex');
  if (key.length !== 32) {
    throw new Error('E2EE PSK must be 32 bytes (64 hex chars)');
  }
  const nonce = randomBytes(12);
  const aad = Buffer.from(`${messageId}|${direction}|media|${timestamp}`, 'utf8');
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(buffer), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    v: 1,
    message_id: String(messageId),
    direction: String(direction),
    ts: Number(timestamp),
    mime_type: String(mimeType),
    filename: String(filename),
    size_bytes: buffer.length,
    nonce: nonce.toString('base64'),
    ciphertext: ciphertext.toString('base64'),
    tag: tag.toString('base64'),
  };
}

export function decryptMediaBlob({
  pskHex,
  blob,
  expectedDirection,
  now = Date.now(),
  maxSkewMs = REPLAY_WINDOW_MS,
}) {
  const key = Buffer.from(String(pskHex || ''), 'hex');
  if (key.length !== 32) {
    throw new Error('E2EE PSK must be 32 bytes (64 hex chars)');
  }
  if (expectedDirection && blob.direction !== expectedDirection) {
    throw new Error(`Media direction mismatch: ${blob.direction}`);
  }
  const ts = Number(blob.ts || 0);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxSkewMs) {
    throw new Error('Media blob timestamp outside 5-minute replay window');
  }
  const nonce = Buffer.from(String(blob.nonce || ''), 'base64');
  const ciphertext = Buffer.from(String(blob.ciphertext || ''), 'base64');
  const tag = Buffer.from(String(blob.tag || ''), 'base64');
  const aad = Buffer.from(`${blob.message_id}|${blob.direction}|media|${ts}`, 'utf8');

  const decipher = createDecipheriv('aes-256-gcm', key, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const buffer = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (buffer.length > MAX_MEDIA_BLOB_BYTES) {
    const err = new Error(`Decrypted media exceeds 10MB limit (${buffer.length} bytes)`);
    err.code = 'MEDIA_TOO_LARGE';
    throw err;
  }
  return {
    buffer,
    mimeType: blob.mime_type || 'application/octet-stream',
    filename: blob.filename || 'media.bin',
  };
}

/**
 * 中转请求 HMAC-SHA256 签名：METHOD + \n + PATH_AND_QUERY + \n + TIMESTAMP + \n + SHA256_HEX(body)
 */
export function signRelayRequest({
  hmacKeyHex,
  method,
  pathWithQuery,
  timestamp = Date.now(),
  bodyBuffer = Buffer.alloc(0),
}) {
  const key = Buffer.from(String(hmacKeyHex || ''), 'hex');
  if (key.length !== 32) {
    throw new Error('Relay HMAC key must be 32 bytes (64 hex chars)');
  }
  const canonical = `${String(method).toUpperCase()}\n${pathWithQuery}\n${timestamp}\n${sha256Hex(bodyBuffer)}`;
  const signature = createHmac('sha256', key).update(canonical).digest('hex');
  return {
    timestamp: String(timestamp),
    signature,
  };
}

export function verifyRelayRequest({
  hmacKeyHex,
  method,
  pathWithQuery,
  timestampHeader,
  signatureHeader,
  bodyBuffer = Buffer.alloc(0),
  now = Date.now(),
  maxSkewMs = REPLAY_WINDOW_MS,
}) {
  const ts = Number(timestampHeader);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > maxSkewMs) {
    return { ok: false, reason: 'timestamp_expired' };
  }
  const expected = signRelayRequest({
    hmacKeyHex,
    method,
    pathWithQuery,
    timestamp: ts,
    bodyBuffer,
  }).signature;
  const actualBuf = Buffer.from(String(signatureHeader || '').trim(), 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return { ok: false, reason: 'invalid_signature' };
  }
  return { ok: true };
}
