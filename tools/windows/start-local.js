#!/usr/bin/env node
import { spawn, execSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  existsSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  appendFileSync,
  statSync,
  renameSync,
  unlinkSync,
} from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import net from 'node:net';
import { getLanIps, resolveLanBindHost } from '../../apps/bridge/src/network.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = resolve(__dirname, '../../');

const ARGS = new Set(process.argv.slice(2));
const DAEMON_MODE = ARGS.has('--daemon') || ARGS.has('--watch');
const NO_BROWSER = ARGS.has('--no-browser') || DAEMON_MODE;

const LOG_DIR = resolve(PROJECT_ROOT, 'data/logs');
const RUN_DIR = resolve(PROJECT_ROOT, 'data/run');
const STATE_FILE = join(RUN_DIR, 'feagle-local.json');
const MAX_LOG_BYTES = 10 * 1024 * 1024; // 10MB 单文件轮转阈值
const MAX_LOG_BACKUPS = 5;

const C = {
  reset: '\x1b[0m',
  bold: '\x1b[1m',
  dim: '\x1b[2m',
  green: '\x1b[32m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  blue: '\x1b[34m',
};

// 敏感凭据日志脱敏（sk-* / ghp_* / gho_* / JWT / Bearer）
function redactSecrets(text) {
  return String(text || '')
    .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g, 'sk-***REDACTED***')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{12,}\b/g, 'ghp_***REDACTED***')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, 'jwt.***REDACTED***')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, '$1***REDACTED***');
}

function rotateLogIfNeeded(filePath) {
  try {
    if (!existsSync(filePath)) return;
    const size = statSync(filePath).size;
    if (size < MAX_LOG_BYTES) return;
    for (let i = MAX_LOG_BACKUPS - 1; i >= 1; i--) {
      const src = `${filePath}.${i}`;
      const dst = `${filePath}.${i + 1}`;
      if (existsSync(src)) {
        try { renameSync(src, dst); } catch {}
      }
    }
    try { renameSync(filePath, `${filePath}.1`); } catch {}
  } catch {}
}

function appendRotatedLog(serviceKey, line) {
  try {
    const filePath = join(LOG_DIR, `${serviceKey}.log`);
    rotateLogIfNeeded(filePath);
    const ts = new Date().toISOString();
    appendFileSync(filePath, `[${ts}] ${redactSecrets(line)}\n`, 'utf8');
  } catch {}
}

// 1. 加载并解析 .env 文件（兼容 Windows CRLF）
function loadEnv() {
  const envPath = resolve(PROJECT_ROOT, '.env');
  if (existsSync(envPath)) {
    const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eqIdx = trimmed.indexOf('=');
      if (eqIdx > 0) {
        const key = trimmed.slice(0, eqIdx).trim();
        let val = trimmed.slice(eqIdx + 1).trim();
        if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
          val = val.slice(1, -1);
        }
        if (!process.env[key]) {
          process.env[key] = val;
        }
      }
    }
  }
}

loadEnv();

// 确保本机 .env 中具备有效的 ANDROID_BRIDGE_TOKEN（首次一键启动自动生成，绝不进 git）
function ensureLocalBridgeToken() {
  const cur = String(process.env.ANDROID_BRIDGE_TOKEN || '').trim();
  if (cur.length >= 24 && !cur.startsWith('replace_with')) return;
  const generated = randomBytes(32).toString('base64url');
  process.env.ANDROID_BRIDGE_TOKEN = generated;
  const envPath = resolve(PROJECT_ROOT, '.env');
  try {
    if (existsSync(envPath)) {
      const content = readFileSync(envPath, 'utf8');
      if (/^\s*ANDROID_BRIDGE_TOKEN\s*=/m.test(content)) {
        const updated = content.replace(/^\s*ANDROID_BRIDGE_TOKEN\s*=.*$/m, `ANDROID_BRIDGE_TOKEN=${generated}`);
        writeFileSync(envPath, updated, 'utf8');
      } else {
        appendFileSync(envPath, `\nANDROID_BRIDGE_TOKEN=${generated}\n`, 'utf8');
      }
    } else {
      writeFileSync(
        envPath,
        `# Auto-generated local Windows secrets (gitignored)\nANDROID_BRIDGE_TOKEN=${generated}\nMUSE_BRIDGE_ENABLED=true\nONEBOT_ENABLED=true\n`,
        'utf8',
      );
    }
    console.log(`${C.green}[安全初始化] 已自动生成本机 ANDROID_BRIDGE_TOKEN 并写入 .env（已 .gitignore）${C.reset}`);
  } catch (err) {
    console.warn(`${C.yellow}[提示] 写入 .env 失败，本次仅在内存生效: ${err.message}${C.reset}`);
  }
}

ensureLocalBridgeToken();

// 基础端口配置（沿用 6190/6191/6192/6199/6185）
const DASHBOARD_PORT = Number(process.env.BOT_DASHBOARD_PORT || process.env.DASHBOARD_HOST_PORT || 6190);
const ANDROID_PORT = Number(process.env.ANDROID_WS_PORT || process.env.ANDROID_WS_HOST_PORT || 6191);
const GATEWAY_OUTBOUND_PORT = Number(process.env.GATEWAY_OUTBOUND_PORT || 6192);
const ONEBOT_PORT = Number(process.env.ONEBOT_REVERSE_WS_PORT || 6199);
const GATEWAY_PORT = Number(process.env.GATEWAY_PORT || 6185);
const MUSE_ENABLED = process.env.MUSE_BRIDGE_ENABLED !== 'false';
const GATEWAY_ENABLED = process.env.GATEWAY_ENABLED !== 'false';

const LAN_IPS = getLanIps();
const PRIMARY_LAN_IP = LAN_IPS[0] || '127.0.0.1';
const DASHBOARD_HOST = resolveLanBindHost(
  process.env.BOT_DASHBOARD_HOST || process.env.DASHBOARD_BIND_HOST || PRIMARY_LAN_IP,
  { serviceName: 'DashboardServer' },
);
const ANDROID_HOST = resolveLanBindHost(
  process.env.ANDROID_WS_HOST || process.env.ANDROID_WS_BIND_HOST || PRIMARY_LAN_IP,
  { serviceName: 'AndroidWechatClient' },
);

function checkPort(host, port, timeoutMs = 600) {
  return new Promise((resolvePromise) => {
    const socket = new net.Socket();
    socket.setTimeout(timeoutMs);
    socket.on('connect', () => {
      socket.destroy();
      resolvePromise(true);
    });
    socket.on('timeout', () => {
      socket.destroy();
      resolvePromise(false);
    });
    socket.on('error', () => {
      resolvePromise(false);
    });
    socket.connect(port, host);
  });
}

function ensureDirs() {
  const dataDir = resolve(PROJECT_ROOT, 'data');
  const dirs = [
    dataDir,
    join(dataDir, 'wechat'),
    join(dataDir, 'android'),
    join(dataDir, 'feishu'),
    join(dataDir, 'muse'),
    LOG_DIR,
    RUN_DIR,
  ];
  for (const d of dirs) {
    if (!existsSync(d)) mkdirSync(d, { recursive: true });
  }
}

function ensureDependenciesAndBuilds() {
  const reg = process.env.NPM_REGISTRY ? `--registry=${process.env.NPM_REGISTRY}` : '';
  const appDirs = ['apps/bridge', 'apps/gateway'];
  if (MUSE_ENABLED && existsSync(resolve(PROJECT_ROOT, 'apps/muse-bridge/package.json'))) {
    appDirs.push('apps/muse-bridge');
  }
  for (const rel of appDirs) {
    const full = resolve(PROJECT_ROOT, rel);
    if (!existsSync(join(full, 'node_modules'))) {
      console.log(`${C.yellow}[启动准备] 检测到 ${rel} 依赖尚未安装，正在安装...${C.reset}`);
      execSync(`npm install --no-audit --no-fund --prefer-offline ${reg}`, {
        cwd: full,
        stdio: 'inherit',
      });
    }
  }

  // 自动构建 gateway dist
  const gatewayDist = resolve(PROJECT_ROOT, 'apps/gateway/dist/index.js');
  if (GATEWAY_ENABLED && !existsSync(gatewayDist)) {
    console.log(`${C.yellow}[启动准备] 正在构建 apps/gateway (tsc)...${C.reset}`);
    execSync('npm run build', {
      cwd: resolve(PROJECT_ROOT, 'apps/gateway'),
      stdio: 'inherit',
    });
  }

  // 自动构建 web 控制台（若 apps/bridge/src/public/index.html 缺失）
  const webDist = resolve(PROJECT_ROOT, 'apps/bridge/src/public/index.html');
  if (!existsSync(webDist) && existsSync(resolve(PROJECT_ROOT, 'apps/web/package.json'))) {
    console.log(`${C.yellow}[启动准备] 正在构建 Web 控制台 (apps/web)...${C.reset}`);
    execSync('npm run build', {
      cwd: resolve(PROJECT_ROOT, 'apps/web'),
      stdio: 'inherit',
    });
  }
}

const managedServices = new Map();
let isShuttingDown = false;

function writeRuntimeState() {
  const services = [];
  for (const [key, entry] of managedServices.entries()) {
    services.push({
      key,
      name: entry.name,
      pid: entry.child?.pid || null,
      restarts: entry.restarts,
      startedAt: entry.startedAt,
    });
  }
  const payload = {
    supervisorPid: process.pid,
    daemonMode: DAEMON_MODE,
    lanIp: PRIMARY_LAN_IP,
    dashboardHost: DASHBOARD_HOST,
    androidHost: ANDROID_HOST,
    ports: {
      dashboard: DASHBOARD_PORT,
      androidWs: ANDROID_PORT,
      gatewayOutbound: GATEWAY_OUTBOUND_PORT,
      onebotWs: ONEBOT_PORT,
      gateway: GATEWAY_PORT,
    },
    updatedAt: new Date().toISOString(),
    services,
  };
  try {
    writeFileSync(STATE_FILE, JSON.stringify(payload, null, 2), 'utf8');
  } catch {}
}

function pipeChildOutput(child, serviceKey, prefix, color) {
  const format = (data, isErr = false) => {
    const text = data.toString('utf8');
    const lines = text.split(/\r?\n/);
    for (const line of lines) {
      const clean = line.trimEnd();
      if (clean.length > 0) {
        const safe = redactSecrets(clean);
        appendRotatedLog(serviceKey, `${isErr ? '[ERR] ' : ''}${safe}`);
        if (!DAEMON_MODE) {
          const streamColor = isErr ? C.red : color;
          console.log(`${streamColor}${prefix}${C.reset} ${safe}`);
        }
      }
    }
  };

  if (child.stdout) child.stdout.on('data', (d) => format(d, false));
  if (child.stderr) child.stderr.on('data', (d) => format(d, true));
}

function spawnSupervised({ key, name, prefix, color, command, args, cwd, env }) {
  const entry = managedServices.get(key) || {
    key,
    name,
    child: null,
    restarts: 0,
    startedAt: null,
  };
  managedServices.set(key, entry);

  const launch = () => {
    if (isShuttingDown) return;
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    entry.child = child;
    entry.startedAt = new Date().toISOString();
    writeRuntimeState();
    pipeChildOutput(child, key, prefix, color);

    child.on('exit', (code, signal) => {
      entry.child = null;
      writeRuntimeState();
      if (isShuttingDown) return;
      const msg = `${name} 意外退出 (code=${code}, signal=${signal})`;
      appendRotatedLog(key, `[SUPERVISOR] ${msg}`);
      console.warn(`${C.yellow}[守护] ${msg}${C.reset}`);
      if (DAEMON_MODE) {
        entry.restarts += 1;
        const backoffMs = Math.min(10_000, 1000 * (2 ** Math.min(entry.restarts - 1, 4)));
        appendRotatedLog(key, `[SUPERVISOR] ${backoffMs}ms 后自动拉起 (第 ${entry.restarts} 次)`);
        setTimeout(() => launch(), backoffMs).unref();
      }
    });
  };

  launch();
}

function killProcessTree(pid) {
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(pid, 'SIGTERM');
    }
  } catch {}
}

function shutdownAll(signal = 'SIGINT') {
  if (isShuttingDown) return;
  isShuttingDown = true;
  console.log(`\n${C.yellow}[系统] 收到退出信号 (${signal})，正在安全停止所有 FEAGLE 本地服务...${C.reset}`);

  for (const entry of managedServices.values()) {
    if (entry.child && entry.child.pid) {
      console.log(`  - 正在停止 ${entry.name} (PID: ${entry.child.pid})...`);
      killProcessTree(entry.child.pid);
    }
  }
  try {
    if (existsSync(STATE_FILE)) unlinkSync(STATE_FILE);
  } catch {}
  console.log(`${C.green}[系统] 所有本地服务已安全退出。${C.reset}`);
  setTimeout(() => process.exit(0), 300).unref();
}

process.on('SIGINT', () => shutdownAll('SIGINT'));
process.on('SIGTERM', () => shutdownAll('SIGTERM'));

async function main() {
  console.log(`${C.cyan}======================================================================${C.reset}`);
  console.log(`${C.bold}${C.green}        FEAGLE-Gateway Windows 本机特供版 (局域网限定 + Muse 桥)        ${C.reset}`);
  console.log(`${C.cyan}======================================================================${C.reset}`);
  console.log(`[运行模式] ${DAEMON_MODE ? '后台守护 (崩溃自动拉起 + 日志轮转)' : '前台交互 (Ctrl+C 安全退出)'}`);
  console.log(`[局域网绑定] Dashboard=${DASHBOARD_HOST}:${DASHBOARD_PORT} (+127.0.0.1) | AndroidWS=${ANDROID_HOST}:${ANDROID_PORT}`);
  console.log(`[日志目录] ${LOG_DIR}`);

  ensureDirs();
  ensureDependenciesAndBuilds();

  // 1. 启动 Muse Bridge (OneBot v11 反向 WS 服务端 127.0.0.1:6199/ws)
  const museEntry = resolve(PROJECT_ROOT, 'apps/muse-bridge/src/index.js');
  if (MUSE_ENABLED && existsSync(museEntry)) {
    const museUp = await checkPort('127.0.0.1', ONEBOT_PORT);
    if (museUp) {
      console.log(`[Muse桥] 端口 127.0.0.1:${ONEBOT_PORT} 已有服务运行，跳过重复拉起。`);
    } else {
      console.log(`[Muse桥] 正在启动 Muse Bridge (ws://127.0.0.1:${ONEBOT_PORT}/ws)...`);
      spawnSupervised({
        key: 'muse-bridge',
        name: 'Muse Bridge',
        prefix: '[Muse]',
        color: C.magenta,
        command: process.execPath,
        args: ['src/index.js'],
        cwd: resolve(PROJECT_ROOT, 'apps/muse-bridge'),
        env: {
          ...process.env,
          DATA_DIR: resolve(PROJECT_ROOT, 'data'),
          MUSE_WS_HOST: '127.0.0.1',
          MUSE_WS_PORT: String(ONEBOT_PORT),
          MUSE_GATEWAY_OUTBOUND_URL: `http://127.0.0.1:${GATEWAY_OUTBOUND_PORT}/gw/outbound`,
        },
      });
    }
  }

  // 2. 启动 Pi-Wx-Gateway (四层漏斗网关 127.0.0.1:6185)
  const gatewayEntry = resolve(PROJECT_ROOT, 'apps/gateway/dist/index.js');
  if (GATEWAY_ENABLED && existsSync(gatewayEntry)) {
    const gwUp = await checkPort('127.0.0.1', GATEWAY_PORT);
    if (gwUp) {
      console.log(`[Gateway] 端口 127.0.0.1:${GATEWAY_PORT} 已有服务运行，跳过重复拉起。`);
    } else {
      console.log(`[Gateway] 正在启动 Pi-Wx-Gateway (http://127.0.0.1:${GATEWAY_PORT})...`);
      spawnSupervised({
        key: 'gateway',
        name: 'Pi-Wx-Gateway',
        prefix: '[Gateway]',
        color: C.blue,
        command: process.execPath,
        args: ['--max-old-space-size=256', 'dist/index.js'],
        cwd: resolve(PROJECT_ROOT, 'apps/gateway'),
        env: {
          ...process.env,
          DATA_DIR: resolve(PROJECT_ROOT, 'data'),
          GATEWAY_PORT: String(GATEWAY_PORT),
          BRIDGE_OUT_URL: `http://127.0.0.1:${GATEWAY_OUTBOUND_PORT}/gw/outbound`,
          PI_CWD: process.env.PI_CWD || PROJECT_ROOT,
        },
      });
    }
  }

  // 3. 启动 WeChat Bridge (控制台 6190 + Android WS 6191 + Outbound 6192 + OneBot Client -> 6199)
  const bridgeUp = (await checkPort('127.0.0.1', DASHBOARD_PORT))
    || (PRIMARY_LAN_IP !== '127.0.0.1' && await checkPort(PRIMARY_LAN_IP, DASHBOARD_PORT));
  if (bridgeUp) {
    console.log(`[Bridge] 端口 ${DASHBOARD_PORT} 已有服务运行，跳过重复拉起。`);
  } else {
    console.log(`[Bridge] 正在启动 WeChat Bridge (Web: ${DASHBOARD_HOST}:${DASHBOARD_PORT} / Android: ${ANDROID_HOST}:${ANDROID_PORT})...`);
    spawnSupervised({
      key: 'bridge',
      name: 'WeChat Bridge',
      prefix: '[Bridge]',
      color: C.cyan,
      command: process.execPath,
      args: ['src/index.js'],
      cwd: resolve(PROJECT_ROOT, 'apps/bridge'),
      env: {
        ...process.env,
        DATA_DIR: resolve(PROJECT_ROOT, 'data'),
        BOT_DASHBOARD_HOST: DASHBOARD_HOST,
        BOT_DASHBOARD_PORT: String(DASHBOARD_PORT),
        ANDROID_WS_HOST: ANDROID_HOST,
        ANDROID_WS_PORT: String(ANDROID_PORT),
        GATEWAY_OUTBOUND_PORT: String(GATEWAY_OUTBOUND_PORT),
        GATEWAY_PORT: String(GATEWAY_PORT),
        GATEWAY_INBOUND_URL: `http://127.0.0.1:${GATEWAY_PORT}/inbound`,
        ONEBOT_ENABLED: MUSE_ENABLED ? 'true' : (process.env.ONEBOT_ENABLED || 'false'),
        MUSE_BRIDGE_ENABLED: MUSE_ENABLED ? 'true' : 'false',
        ONEBOT_WS_URL: `ws://127.0.0.1:${ONEBOT_PORT}/ws`,
      },
    });
  }

  writeRuntimeState();

  console.log(`\n${C.green}======================================================================${C.reset}`);
  console.log(`${C.bold}${C.green}              FEAGLE-Gateway Windows 本机服务栈已就绪                  ${C.reset}`);
  console.log(`${C.green}======================================================================${C.reset}`);
  console.log(`  ${C.bold}1. Web 管理控制台 (仅本机与局域网):${C.reset}`);
  console.log(`     - 本机地址:   ${C.cyan}http://127.0.0.1:${DASHBOARD_PORT}${C.reset}`);
  console.log(`     - 局域网地址: ${C.cyan}http://${PRIMARY_LAN_IP}:${DASHBOARD_PORT}${C.reset}`);
  console.log(`  ${C.bold}2. 三星平板局域网配对:${C.reset}`);
  console.log(`     - 平板与电脑须在同一局域网，访问控制台点击【扫码配对】`);
  console.log(`     - Android WS: ${C.cyan}ws://${PRIMARY_LAN_IP}:${ANDROID_PORT}/android${C.reset}`);
  console.log(`     - ${C.yellow}固定 IP 建议: 请在路由器 DHCP 静态分配或 Windows 网卡中将本机固定为 ${PRIMARY_LAN_IP}${C.reset}`);
  console.log(`       ${C.dim}(若局域网 IP 变化，刷新控制台配对页即可自动用新 IP 重新生成二维码)${C.reset}`);
  console.log(`  ${C.bold}3. 内部服务 (仅 127.0.0.1):${C.reset}`);
  console.log(`     - Gateway:    http://127.0.0.1:${GATEWAY_PORT}/health`);
  console.log(`     - Outbound:   http://127.0.0.1:${GATEWAY_OUTBOUND_PORT}/gw/outbound`);
  console.log(`     - Muse 桥:    ws://127.0.0.1:${ONEBOT_PORT}/ws`);
  console.log(`  ${C.bold}4. 常用命令:${C.reset}`);
  console.log(`     - 体检状态:   .\\feagle.cmd doctor`);
  console.log(`     - 停止服务:   .\\feagle.cmd stop`);
  console.log(`     - 防火墙规则: .\\feagle.cmd firewall apply`);
  console.log(`     - 开机自启:   .\\feagle.cmd daemon install`);
  console.log(`${C.green}======================================================================${C.reset}\n`);

  if (!NO_BROWSER) {
    setTimeout(() => {
      try {
        execSync(`powershell -NoProfile -Command "Start-Process 'http://127.0.0.1:${DASHBOARD_PORT}'"`, {
          windowsHide: true,
        });
      } catch {}
    }, 2500).unref();
  }
}

main().catch((err) => {
  console.error(`${C.red}[启动失败]${C.reset}`, err);
  process.exit(1);
});
