import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { generateKeyHex, keyFingerprint } from './crypto.js';

/**
 * 群聊绝对禁止的 Shell / 文件操作指令特征
 */
const GROUP_FORBIDDEN_PATTERNS = [
  /^\s*\/(sh|shell|exec|cmd|bash|ps|powershell|run|write|edit|delete|rm|file)\b/i,
  /\b(powershell|cmd\.exe|bash|sh\s+-c|rm\s+-rf|del\s+\/|taskkill|netsh|reg\s+add)\b/i,
  /(执行命令|跑命令|运行命令|运行脚本|修改文件|改文件|写文件|删文件|删除文件|打开终端|执行\s*shell)/i,
];

/**
 * 私聊中需要主人二次确认的执行类指令特征（改文件、跑命令、发消息给他人）
 */
const PRIVATE_EXEC_PATTERNS = [
  /^\s*\/(sh|shell|exec|cmd|bash|ps|powershell|run|write|edit|delete|rm|send|msg|forward)\b/i,
  /\b(powershell|cmd\.exe|bash|npm\s+run|git\s+push|git\s+commit|rm\s+|del\s+|mv\s+|cp\s+)\b/i,
  /(执行命令|跑命令|运行命令|运行脚本|修改文件|改文件|写文件|删文件|删除文件|发消息给|帮我发给|群发|转发给|代发)/i,
];

export function generateBindCode() {
  const hex = randomBytes(4).toString('hex').toUpperCase();
  return `MUSE-${hex.slice(0, 4)}-${hex.slice(4, 8)}`;
}

export function generateConfirmCode() {
  return randomBytes(2).toString('hex').toUpperCase();
}

export class OwnerConfigStore {
  constructor(configPath) {
    this.configPath = configPath;
    this.data = this.load();
  }

  load() {
    mkdirSync(dirname(this.configPath), { recursive: true });
    if (existsSync(this.configPath)) {
      try {
        const parsed = JSON.parse(readFileSync(this.configPath, 'utf8'));
        const ownerUserId = parsed.ownerUserId ? String(parsed.ownerUserId) : '';
        const allowlist = Array.isArray(parsed.allowlist)
          ? parsed.allowlist.map(String)
          : (ownerUserId ? [ownerUserId] : []);
        const data = {
          ownerUserId,
          ownerNickname: parsed.ownerNickname || '',
          allowlist: Array.from(new Set(allowlist.filter(Boolean))),
          pendingUnknowns: parsed.pendingUnknowns && typeof parsed.pendingUnknowns === 'object'
            ? parsed.pendingUnknowns
            : {},
          bindCode: parsed.bindCode || (ownerUserId ? '' : generateBindCode()),
          boundAt: parsed.boundAt || null,
          localApiToken: parsed.localApiToken || randomBytes(24).toString('base64url'),
          e2eePsk: parsed.e2eePsk || generateKeyHex(32),
          relayHmacKey: parsed.relayHmacKey || generateKeyHex(32),
        };
        if (!parsed.e2eePsk || !parsed.relayHmacKey || !Array.isArray(parsed.allowlist)) {
          this.save(data);
        }
        return data;
      } catch {
        // fallback to fresh config
      }
    }
    const envOwner = process.env.MUSE_OWNER_USER_ID ? String(process.env.MUSE_OWNER_USER_ID).trim() : '';
    const fresh = {
      ownerUserId: envOwner,
      ownerNickname: '',
      allowlist: envOwner ? [envOwner] : [],
      pendingUnknowns: {},
      bindCode: envOwner ? '' : generateBindCode(),
      boundAt: envOwner ? new Date().toISOString() : null,
      localApiToken: randomBytes(24).toString('base64url'),
      e2eePsk: generateKeyHex(32),
      relayHmacKey: generateKeyHex(32),
    };
    this.save(fresh);
    return fresh;
  }

  save(nextData = this.data) {
    this.data = nextData;
    mkdirSync(dirname(this.configPath), { recursive: true });
    writeFileSync(this.configPath, JSON.stringify(this.data, null, 2), 'utf8');
  }

  getOwnerUserId() {
    return this.data.ownerUserId || '';
  }

  getBindCode() {
    if (!this.data.ownerUserId && !this.data.bindCode) {
      this.data.bindCode = generateBindCode();
      this.save();
    }
    return this.data.bindCode || '';
  }

  rotateBindCode() {
    this.data.ownerUserId = '';
    this.data.ownerNickname = '';
    this.data.allowlist = [];
    this.data.boundAt = null;
    this.data.bindCode = generateBindCode();
    this.save();
    return this.data.bindCode;
  }

  tryBind(userId, nickname, code) {
    if (this.data.ownerUserId) {
      return { ok: false, reason: 'already_bound' };
    }
    const expected = String(this.data.bindCode || '').trim().toUpperCase();
    const provided = String(code || '').trim().toUpperCase();
    if (!expected || provided !== expected) {
      return { ok: false, reason: 'invalid_code' };
    }
    this.data.ownerUserId = String(userId);
    this.data.ownerNickname = String(nickname || '');
    this.data.allowlist = Array.from(new Set([...(this.data.allowlist || []), String(userId)]));
    this.data.bindCode = '';
    this.data.boundAt = new Date().toISOString();
    this.save();
    return { ok: true, ownerUserId: this.data.ownerUserId };
  }

  isOwner(userId) {
    const uid = String(userId || '');
    if (!uid) return false;
    if (this.data.ownerUserId && uid === String(this.data.ownerUserId)) return true;
    return Array.isArray(this.data.allowlist) && this.data.allowlist.includes(uid);
  }

  recordUnknownSender(userId, nickname = '') {
    const uid = String(userId || '');
    if (!uid) return;
    if (!this.data.pendingUnknowns || typeof this.data.pendingUnknowns !== 'object') {
      this.data.pendingUnknowns = {};
    }
    const prev = this.data.pendingUnknowns[uid] || { count: 0, nickname: '', lastSeenAt: '' };
    this.data.pendingUnknowns[uid] = {
      count: prev.count + 1,
      nickname: nickname || prev.nickname || '',
      lastSeenAt: new Date().toISOString(),
    };
    this.save();
  }

  /**
   * 白名单审批单向锁：仅允许 local_cli 或 muse_main_chat 来源提权，严禁微信渠道提权
   */
  allowSender(userId, source = 'wechat') {
    if (source !== 'local_cli' && source !== 'muse_main_chat') {
      return { ok: false, reason: 'forbidden_escalation_source' };
    }
    const uid = String(userId || '').trim();
    if (!uid) return { ok: false, reason: 'empty_user_id' };
    this.data.allowlist = Array.from(new Set([...(this.data.allowlist || []), uid]));
    if (this.data.pendingUnknowns && this.data.pendingUnknowns[uid]) {
      delete this.data.pendingUnknowns[uid];
    }
    this.save();
    return { ok: true, allowlist: this.data.allowlist };
  }

  keyFingerprints() {
    return {
      e2eePsk: keyFingerprint(this.data.e2eePsk),
      relayHmacKey: keyFingerprint(this.data.relayHmacKey),
    };
  }

  publicSnapshot() {
    return {
      bound: Boolean(this.data.ownerUserId),
      ownerUserId: this.data.ownerUserId || null,
      ownerNickname: this.data.ownerNickname || null,
      allowlistCount: (this.data.allowlist || []).length,
      pendingUnknownCount: Object.keys(this.data.pendingUnknowns || {}).length,
      boundAt: this.data.boundAt || null,
      hasBindCode: Boolean(this.data.bindCode),
      keyFingerprints: this.keyFingerprints(),
    };
  }
}

export function isGroupForbiddenCommand(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  return GROUP_FORBIDDEN_PATTERNS.some((re) => re.test(s));
}

export function classifyPrivateCommand(text) {
  const s = String(text || '').trim();
  if (!s) return 'query';
  if (PRIVATE_EXEC_PATTERNS.some((re) => re.test(s))) {
    return 'exec';
  }
  return 'query';
}

/**
 * 解析绑定指令：/bind MUSE-XXXX-XXXX 或 绑定 MUSE-XXXX-XXXX
 */
export function parseBindCommand(text) {
  const m = String(text || '').trim().match(/^(?:\/bind|绑定)\s+(MUSE-[A-Z0-9]{4}-[A-Z0-9]{4})$/i);
  return m ? m[1].toUpperCase() : null;
}

/**
 * 解析二次确认指令：确认 <CODE> / 取消 <CODE> / Y / N
 */
export function parseConfirmCommand(text) {
  const trimmed = String(text || '').trim();
  const approve = trimmed.match(/^(?:确认|同意|执行|\/confirm|yes|y)(?:\s+([A-Z0-9]{4,8}))?$/i);
  if (approve) return { decision: 'approve', code: approve[1] ? approve[1].toUpperCase() : null };
  const deny = trimmed.match(/^(?:取消|拒绝|中止|\/cancel|no|n)(?:\s+([A-Z0-9]{4,8}))?$/i);
  if (deny) return { decision: 'deny', code: deny[1] ? deny[1].toUpperCase() : null };
  return null;
}
