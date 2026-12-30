import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { OwnerConfigStore } from './policy.js';
import { MuseStore } from './store.js';
import { MuseBridgeServer } from './server.js';
import { MuseRelayClient } from './relay-client.js';
import { safeLog } from './redact.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const REPO_ROOT = resolve(__dirname, '../../..');
const DATA_ROOT = process.env.DATA_DIR ? resolve(process.env.DATA_DIR) : join(REPO_ROOT, 'data');
const MUSE_DIR = join(DATA_ROOT, 'muse');

const dbPath = process.env.MUSE_DB_PATH || join(MUSE_DIR, 'muse-bridge.sqlite');
const mediaRoot = process.env.MUSE_MEDIA_DIR || join(MUSE_DIR, 'media');
const secretsPath = process.env.MUSE_SECRETS_PATH || join(MUSE_DIR, 'muse-secrets.json');
const relayStatusPath = process.env.MUSE_RELAY_STATUS_PATH || join(MUSE_DIR, 'relay-status.json');

const wsHost = process.env.MUSE_WS_HOST || '127.0.0.1';
const wsPort = Number(process.env.MUSE_WS_PORT || process.env.ONEBOT_REVERSE_WS_PORT || 6199);
const hookApiPort = Number(process.env.MUSE_HOOK_API_PORT || 6198);
const debounceMs = Number(process.env.MUSE_DEBOUNCE_MS ?? 2500);
const relayUrl = String(process.env.MUSE_RELAY_URL || '').trim();

const ownerConfig = new OwnerConfigStore(secretsPath);
const store = new MuseStore({ dbPath, mediaRoot });

let relayClient = null;
const server = new MuseBridgeServer({
  store,
  ownerConfig,
  wsHost,
  wsPort,
  hookApiPort,
  debounceMs,
  onInboxReady: () => relayClient?.notifyNewInbox(),
});

relayClient = new MuseRelayClient({
  relayUrl,
  relayApiKey: ownerConfig.data.relayApiKey,
  getMusePublicKeyPem: () => ownerConfig.data.musePublicKeyPem,
  localRsaPrivateKeyPem: ownerConfig.data.localRsaPrivateKeyPem,
  localX25519PrivateKeyPem: ownerConfig.data.localX25519PrivateKeyPem,
  store,
  statusPath: relayStatusPath,
  onOutboxEnqueued: () => void server.flushOutbox(),
});

async function main() {
  await server.start();
  relayClient.writeStatus();
  if (relayUrl) {
    relayClient.start();
  }
}

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  safeLog('INFO', `Received ${signal}, shutting down MuseBridge...`);
  relayClient?.stop();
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
