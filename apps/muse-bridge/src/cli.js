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
    case 'keys': {
      const fps = ownerConfig.keyFingerprints();
      console.log('=== Muse E2EE & Relay Key Fingerprints (SHA-256 前 8 位) ===');
      console.log(`  E2EE PSK 指纹:       ${fps.e2eePsk}`);
      console.log(`  Relay HMAC Key 指纹: ${fps.relayHmacKey}`);
      if (args.includes('--show-secrets')) {
        console.log('\n[注意] 以下密钥仅在本机终端显示，严禁粘贴进公开聊天或提交到 Git：');
        console.log(`  MUSE_E2EE_PSK=${ownerConfig.data.e2eePsk}`);
        console.log(`  RELAY_HMAC_KEY=${ownerConfig.data.relayHmacKey}`);
      } else {
        console.log('\n如需查看明文密钥以便通过安全通道配置到 Muse/中转端，请运行:');
        console.log('  .\\feagle.cmd muse keys --show-secrets');
      }
      break;
    }
    default:
      console.log('用法: .\\feagle.cmd muse <status|bind [--reset]|allow <id>|unknowns|keys [--show-secrets]|inbox|reply <chatId> <text>>');
  }
} finally {
  store.close();
}
