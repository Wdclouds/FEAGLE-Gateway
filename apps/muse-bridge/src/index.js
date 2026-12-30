import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OwnerConfigStore } from './policy.js';
import { MuseStore } from './store.js';
import { MuseBridgeServer } from './server.js';
import { safeLog } from './redact.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../../..');
const DATA_ROOT = process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : join(REPO_ROOT, 'data');
const MUSE_DIR = join(DATA_ROOT, 'muse');

const dbPath = process.env.MUSE_DB_PATH || join(MUSE_DIR, 'muse-bridge.sqlite');
const mediaRoot = process.env.MUSE_MEDIA_DIR || join(MUSE_DIR, 'media');
const secretsPath = process.env.MUSE_SECRETS_PATH || join(MUSE_DIR, 'muse-secrets.json');

const wsHost = process.env.MUSE_WS_HOST || '127.0.0.1';
const wsPort = Number(process.env.MUSE_WS_PORT || process.env.ONEBOT_REVERSE_WS_PORT || 6199);
const hookApiPort = Number(process.env.MUSE_HOOK_API_PORT || 6198);

const ownerConfig = new OwnerConfigStore(secretsPath);
const store = new MuseStore({ dbPath, mediaRoot });
const server = new MuseBridgeServer({
  store,
  ownerConfig,
  wsHost,
  wsPort,
  hookApiPort,
});

async function main() {
  await server.start();
}

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  safeLog('INFO', `Received ${signal}, shutting down MuseBridge...`);
  await server.stop();
  store.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

main().catch((err) => {
  safeLog('ERROR', `Startup failed: ${err.message}`);
  process.exit(1);
});
