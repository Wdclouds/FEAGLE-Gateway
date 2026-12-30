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
    default:
      console.log('用法: .\\feagle.cmd muse <status|bind [--reset]|inbox|reply <chatId> <text>>');
  }
} finally {
  store.close();
}
