import {
  constants,
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  privateDecrypt,
  publicEncrypt,
  randomBytes,
} from 'node:crypto';

export const MAX_MEDIA_BLOB_BYTES = 10 * 1024 * 1024; // 10MB 单文件上限
export const REPLAY_WINDOW_MS = 5 * 60 * 1000; // 5 分钟防重放窗口
export const ALG_RSA_HYBRID = 'rsa-oaep-sha256+aes-256-gcm';
export const ALG_X25519_HYBRID = 'x25519-hkdf-sha256+aes-256-gcm';
const X25519_HKDF_INFO = Buffer.from('feagle-muse-e2ee-v2', 'utf8');

export function generateKeyHex(bytes = 32) {
  return randomBytes(bytes).toString('hex');
}

export function keyFingerprint(keyStr) {
  if (!keyStr) return '--';
  return createHash('sha256').update(String(keyStr), 'utf8').digest('hex').slice(0, 8);
}

export function generateRsaKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

export function generateX25519KeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync('x25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: publicKey, privateKeyPem: privateKey };
}

export function detectPublicKeyType(publicKeyPem) {
  const keyObj = createPublicKey(String(publicKeyPem || '').trim());
  return keyObj.asymmetricKeyType; // 'rsa' | 'x25519'
}

/**
 * 混合端到端加密 (v2)：
 * - 若对端公钥为 RSA：随机生成 32B 会话密钥，RSA-OAEP-SHA256 加密会话密钥，AES-256-GCM 加密载荷
 * - 若对端公钥为 X25519：生成临时 X25519 密钥对做 ECDH，HKDF-SHA256(salt=nonce, info='feagle-muse-e2ee-v2') 派生 32B 会话密钥，AES-256-GCM 加密载荷
 * - AAD 绑定 `${message_id}|${direction}|${ts}`，防重放与防方向篡改
 * - 返回 { envelope, sessionKey }，同一条消息的媒体 blob 可复用 sessionKey（各自独立 nonce）
 */
export function encryptHybridPayload({
  recipientPublicKeyPem,
  messageId,
  direction,
  timestamp = Date.now(),
  plaintextObj,
}) {
  const msgId = String(messageId || '').trim();
  const dir = String(direction || '').trim();
  if (!msgId || !['inbox', 'outbox'].includes(dir)) {
    throw new Error('Invalid messageId or direction');
  }
  const ts = Number(timestamp);
  const pubKeyObj = createPublicKey(String(recipientPublicKeyPem || '').trim());
  const keyType = pubKeyObj.asymmetricKeyType;
  const nonce = randomBytes(12);
  const aad = Buffer.from(`${msgId}|${dir}|${ts}`, 'utf8');
  const plaintext = Buffer.from(JSON.stringify(plaintextObj), 'utf8');

  let sessionKey;
  let alg;
  let keyMaterialFields;

  if (keyType === 'rsa') {
    sessionKey = randomBytes(32);
    const wrapped = publicEncrypt(
      { key: pubKeyObj, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      sessionKey,
    );
    alg = ALG_RSA_HYBRID;
    keyMaterialFields = { encrypted_key: wrapped.toString('base64') };
  } else if (keyType === 'x25519') {
    const eph = generateKeyPairSync('x25519');
    const sharedSecret = diffieHellman({
      privateKey: eph.privateKey,
      publicKey: pubKeyObj,
    });
    sessionKey = Buffer.from(hkdfSync('sha256', sharedSecret, nonce, X25519_HKDF_INFO, 32));
    const ephPubDer = eph.publicKey.export({ type: 'spki', format: 'der' });
    alg = ALG_X25519_HYBRID;
    keyMaterialFields = { ephemeral_pub: ephPubDer.toString('base64') };
  } else {
    throw new Error(`Unsupported recipient public key type: ${keyType} (expected rsa or x25519)`);
  }

  const cipher = createCipheriv('aes-256-gcm', sessionKey, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    sessionKey,
    envelope: {
      v: 2,
      alg,
      message_id: msgId,
      direction: dir,
      ts,
      ...keyMaterialFields,
      nonce: nonce.toString('base64'),
      ciphertext: ciphertext.toString('base64'),
      tag: tag.toString('base64'),
    },
  };
}

/**
 * 混合端到端解密 (v2)：自动按 envelope.alg 选用本端 RSA 或 X25519 私钥解出会话密钥并解密 AES-256-GCM
 */
export function decryptHybridPayload({
  rsaPrivateKeyPem = '',
  x25519PrivateKeyPem = '',
  envelope,
  expectedDirection,
  now = Date.now(),
  maxSkewMs = REPLAY_WINDOW_MS,
}) {
  if (!envelope || envelope.v !== 2) {
    throw new Error('Expected v2 hybrid E2EE envelope');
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

  let sessionKey;
  if (envelope.alg === ALG_RSA_HYBRID) {
    if (!rsaPrivateKeyPem) throw new Error('Local RSA private key not configured');
    const privKeyObj = createPrivateKey(rsaPrivateKeyPem);
    sessionKey = privateDecrypt(
      { key: privKeyObj, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      Buffer.from(String(envelope.encrypted_key || ''), 'base64'),
    );
  } else if (envelope.alg === ALG_X25519_HYBRID) {
    if (!x25519PrivateKeyPem) throw new Error('Local X25519 private key not configured');
    const privKeyObj = createPrivateKey(x25519PrivateKeyPem);
    const ephPubObj = createPublicKey({
      key: Buffer.from(String(envelope.ephemeral_pub || ''), 'base64'),
      format: 'der',
      type: 'spki',
    });
    const sharedSecret = diffieHellman({ privateKey: privKeyObj, publicKey: ephPubObj });
    sessionKey = Buffer.from(hkdfSync('sha256', sharedSecret, nonce, X25519_HKDF_INFO, 32));
  } else {
    throw new Error(`Unsupported hybrid algorithm: ${envelope.alg}`);
  }

  const decipher = createDecipheriv('aes-256-gcm', sessionKey, nonce);
  decipher.setAAD(aad);
  decipher.setAuthTag(tag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return {
    sessionKey,
    payload: JSON.parse(plaintext.toString('utf8')),
  };
}

/**
 * 使用同一条消息的 32B sessionKey 加密媒体文件（独立 12B nonce，硬上限 10MB）
 */
export function encryptMediaWithSessionKey({
  sessionKey,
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
  const nonce = randomBytes(12);
  const aad = Buffer.from(`${messageId}|${direction}|media|${timestamp}`, 'utf8');
  const cipher = createCipheriv('aes-256-gcm', sessionKey, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(buffer), cipher.final()]);
  const tag = cipher.getAuthTag();

  return {
    v: 2,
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

export function decryptMediaWithSessionKey({
  sessionKey,
  blob,
  expectedDirection,
  now = Date.now(),
  maxSkewMs = REPLAY_WINDOW_MS,
}) {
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

  const decipher = createDecipheriv('aes-256-gcm', sessionKey, nonce);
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
