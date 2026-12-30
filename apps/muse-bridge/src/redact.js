// 日志与审计脱敏工具：抹去 sk-*、ghp_*、gho_*、JWT、Bearer Token、明文密钥参数。
export function redactText(input) {
  if (input === null || input === undefined) return '';
  return String(input)
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, 'sk-***REDACTED***')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{12,}\b/g, 'ghp_***REDACTED***')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, 'jwt.***REDACTED***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1***REDACTED***')
    .replace(/((?:api[_-]?key|token|secret|password)\s*[=:]\s*)([^\s,"';]+)/gi, '$1***REDACTED***');
}

export function safeLog(level, message, meta = null) {
  const ts = new Date().toISOString();
  const cleanMsg = redactText(message);
  const metaStr = meta ? ` ${redactText(JSON.stringify(meta))}` : '';
  const line = `[${ts}] [MuseBridge] [${level}] ${cleanMsg}${metaStr}`;
  if (level === 'ERROR') {
    console.error(line);
  } else if (level === 'WARN') {
    console.warn(line);
  } else {
    console.log(line);
  }
}
