import { createHash, timingSafeEqual } from 'node:crypto';

export function keyFingerprint(keyStr) {
  if (!keyStr) return '--';
  return createHash('sha256').update(String(keyStr), 'utf8').digest('hex').slice(0, 8);
}

/**
 * 中转端单密钥请求头鉴权：
 * 支持 Authorization: Bearer <RELAY_API_KEY> 或 X-Relay-Key: <RELAY_API_KEY>
 * 中转端仅校验 API Key，绝不持有端到端解密私钥，永不解密载荷。
 */
export function verifyApiKeyRequest({ expectedApiKey, authHeader, xRelayKeyHeader }) {
  const expected = String(expectedApiKey || '').trim();
  if (expected.length < 32) {
    return { ok: false, reason: 'server_key_misconfigured' };
  }

  let supplied = '';
  const auth = String(authHeader || '').trim();
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(auth);
  if (bearerMatch) {
    supplied = bearerMatch[1].trim();
  } else if (xRelayKeyHeader) {
    supplied = String(xRelayKeyHeader).trim();
  }

  if (!supplied) {
    return { ok: false, reason: 'missing_api_key' };
  }

  const a = Buffer.from(supplied, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, reason: 'invalid_api_key' };
  }
  return { ok: true };
}
