import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RelayStore } from './store.js';
import { MuseRelayServer } from './server.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const APP_ROOT = resolve(__dirname, '..');

const host = process.env.RELAY_HOST || '127.0.0.1';
const port = Number(process.env.RELAY_PORT || 6200);
const dbPath = process.env.RELAY_DB_PATH || join(APP_ROOT, 'data', 'relay.sqlite');
const apiKey = String(process.env.RELAY_API_KEY || process.env.RELAY_HMAC_KEY || '').trim();

if (!apiKey || apiKey.length < 32) {
  console.error('[MuseRelay] FATAL: RELAY_API_KEY (>=32 chars) is required.');
  process.exit(1);
}

const store = new RelayStore(dbPath);
const server = new MuseRelayServer({ store, apiKey, host, port });

async function main() {
  await server.start();
}

let stopping = false;
async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  console.log(`[MuseRelay] received ${signal}, shutting down...`);
  await server.stop();
  store.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

main().catch((err) => {
  console.error('[MuseRelay] startup failed:', err.message);
  process.exit(1);
});
