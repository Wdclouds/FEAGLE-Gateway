#!/usr/bin/env node
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OwnerConfigStore } from './policy.js';
import { MuseStore } from './store.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../../..');
const DATA_ROOT = process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : join(REPO_ROOT, 'data');
const MUSE_DIR = join(DATA_ROOT, 'muse');

const dbPath = process.env.MUSE_DB_PATH || join(MUSE_DIR, 'muse-bridge.sqlite');
const mediaRoot = process.env.MUSE_MEDIA_DIR || join(MUSE_DIR, 'media');
const secretsPath = process.env.MUSE_SECRETS_PATH || join(MUSE_DIR, 'muse-secrets.json');

const [, , cmd = 'status', ...args] = process.argv;

const ownerConfig = new OwnerConfigStore(secretsPath);
const store = new MuseStore({ dbPath, mediaRoot });

try {
  switch (cmd) {
    case 'status': {
      console.log('=== Muse Bridge Status ===');
      console.log('Owner:', JSON.stringify(ownerConfig.publicSnapshot(), null, 2));
      console.log('Queue Stats:', JSON.stringify(store.stats(), null, 2));
      if (!ownerConfig.getOwnerUserId()) {
        console.log(`\n未绑定主人！请在微信私聊发送: /bind ${ownerConfig.getBindCode()}`);
      }
      break;
    }
    case 'bind': {
      if (args.includes('--reset')) {
        const code = ownerConfig.rotateBindCode();
        console.log(`已重置主人绑定！新绑定码: ${code}`);
        console.log(`请用本人微信号私聊发送: /bind ${code}`);
      } else if (ownerConfig.getOwnerUserId()) {
        console.log(`已绑定主人: ${ownerConfig.data.ownerNickname || ''} (${ownerConfig.getOwnerUserId()})`);
        console.log('如需重新绑定，请运行: .\\feagle.cmd muse bind --reset');
      } else {
        const code = ownerConfig.getBindCode();
        console.log(`首次绑定码: ${code}`);
        console.log(`请用本人微信号私聊发送: /bind ${code}`);
      }
      break;
    }
    case 'inbox': {
      const events = store.listInboxEvents({ limit: 20 });
      console.log(JSON.stringify(events, null, 2));
      break;
    }
    case 'reply': {
      const [chatId, ...rest] = args;
      const text = rest.join(' ').trim();
      if (!chatId || !text) {
        console.error('用法: .\\feagle.cmd muse reply <chatId> <回复内容>');
        process.exitCode = 1;
        break;
      }
      const id = store.enqueueReply({
        chatId,
        chatType: 'private',
        text,
      });
      console.log(`已写入出站回复队列 (outbox id=${id})，Muse Bridge 将自动发往微信。`);
      break;
    }
    case 'allow': {
      const targetId = args[0];
      if (!targetId) {
        console.error('用法: .\\feagle.cmd muse allow <senderId>');
        process.exitCode = 1;
        break;
      }
      const res = ownerConfig.allowSender(targetId, 'local_cli');
      console.log(res.ok ? `已通过本机 CLI 批准白名单: ${targetId}` : `批准失败: ${res.reason}`);
      break;
    }
    case 'unknowns': {
      console.log(JSON.stringify(ownerConfig.data.pendingUnknowns || {}, null, 2));
      break;
    }
    case 'set-pubkey': {
      const arg = args[0];
      if (!arg) {
        console.error('用法: .\\feagle.cmd muse set-pubkey <Muse公钥文件路径>');
        process.exitCode = 1;
        break;
      }
      const { readFileSync, existsSync } = await import('node:fs');
      const pem = existsSync(arg) ? readFileSync(arg, 'utf8') : arg;
      const res = ownerConfig.setMusePublicKey(pem);
      console.log(`已保存 Muse 公钥 (type=${res.keyType}, fp=${res.fingerprint})。请重启守护使之生效: .\\feagle.cmd daemon stop && .\\feagle.cmd daemon start`);
      break;
    }
    case 'pubkey': {
      console.log('=== 本机 RSA-2048 公钥 (可安全发给 Muse 用于加密回复) ===');
      console.log(ownerConfig.data.localRsaPublicKeyPem.trim());
      console.log('\n=== 本机 X25519 公钥 (可安全发给 Muse 用于加密回复) ===');
      console.log(ownerConfig.data.localX25519PublicKeyPem.trim());
      break;
    }
    case 'keys': {
      const fps = ownerConfig.keyFingerprints();
      console.log('=== Muse Relay API Key & 公钥指纹 (SHA-256 前 8 位) ===');
      console.log(`  RELAY_API_KEY 指纹:   ${fps.relayApiKey}`);
      console.log(`  本机 RSA 公钥指纹:    ${fps.localRsaPub}`);
      console.log(`  本机 X25519 公钥指纹: ${fps.localX25519Pub}`);
      console.log(`  Muse 公钥指纹:        ${fps.musePub}`);
      if (args.includes('--show-secrets')) {
        console.log('\n[注意] 以下仅包含一把中转 API Key（填入 Muse 保险库连接器），严禁发进聊天或 Git：');
        console.log(`  RELAY_API_KEY=${ownerConfig.data.relayApiKey}`);
      } else {
        console.log('\n如需查看明文 RELAY_API_KEY 填入 Muse 安全保险库，请运行:');
        console.log('  .\\feagle.cmd muse keys --show-secrets');
      }
      break;
    }
    default:
      console.log('用法: .\\feagle.cmd muse <status|bind [--reset]|allow <id>|unknowns|keys [--show-secrets]|pubkey|set-pubkey <pem文件>|inbox|reply <chatId> <text>>');
  }
} finally {
  store.close();
}
