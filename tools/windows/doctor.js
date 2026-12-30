import { existsSync, readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runSystemDiagnosis } from '../../apps/bridge/src/doctor.js';
import { keyFingerprint, signRelayRequest } from '../../apps/muse-bridge/src/crypto.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = resolve(__dirname, '../../');
const STATE_FILE = resolve(PROJECT_ROOT, 'data/run/feagle-local.json');
const RELAY_STATUS_FILE = resolve(PROJECT_ROOT, 'data/muse/relay-status.json');
const MUSE_SECRETS_FILE = resolve(PROJECT_ROOT, 'data/muse/muse-secrets.json');

function loadLocalEnv() {
  const envPath = resolve(PROJECT_ROOT, '.env');
  if (!existsSync(envPath)) return;
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq > 0) {
      const k = t.slice(0, eq).trim();
      const v = t.slice(eq + 1).trim();
      if (!process.env[k]) process.env[k] = v;
    }
  }
}

loadLocalEnv();

function checkNodeMinVersion(versionStr, minMajor = 22, minMinor = 5) {
  const m = String(versionStr || '').match(/v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > minMajor || (major === minMajor && minor >= minMinor);
}

function isPidAlive(pid) {
  if (!pid) return false;
  try {
    process.kill(Number(pid), 0);
    return true;
  } catch {
    return false;
  }
}

function queryWindowsFirewall() {
  if (process.platform !== 'win32') return { available: false, rules: [] };
  try {
    const out = execSync(
      'powershell -NoProfile -Command "Get-NetFirewallRule -Group \'FEAGLE-Gateway-LAN\' -ErrorAction SilentlyContinue | Select-Object Name,Action,Profile,Enabled | ConvertTo-Json -Compress"',
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 4000 },
    ).trim();
    if (!out) return { available: true, rules: [] };
    const parsed = JSON.parse(out);
    return { available: true, rules: Array.isArray(parsed) ? parsed : [parsed] };
  } catch {
    return { available: false, rules: [] };
  }
}

function queryScheduledTask() {
  if (process.platform !== 'win32') return null;
  try {
    const out = execSync(
      'powershell -NoProfile -Command "$t = Get-ScheduledTask -TaskName \'FEAGLE-Gateway-Local\' -ErrorAction SilentlyContinue; if ($t) { $t | Select-Object TaskName,State | ConvertTo-Json -Compress }"',
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, timeout: 4000 },
    ).trim();
    if (!out) return null;
    return JSON.parse(out);
  } catch {
    return null;
  }
}

async function main() {
  console.log('\x1b[36m==================================================================\x1b[0m');
  console.log('\x1b[1m\x1b[32m      FEAGLE-Gateway Windows 本机特供版 健康体检 (Doctor)         \x1b[0m');
  console.log('\x1b[36m==================================================================\x1b[0m\n');

  try {
    const report = await runSystemDiagnosis();

    // 1. 宿主机运行时与网络
    console.log('\x1b[1m[1] 宿主机运行时与局域网网络:\x1b[0m');
    const verOk = checkNodeMinVersion(report.runtime.node.version, 22, 5);
    const nodeStatus = verOk && report.runtime.node.sqliteSupported
      ? '\x1b[32m[PASS - >=22.5 & node:sqlite]\x1b[0m'
      : '\x1b[31m[FAIL - 需 Node.js >= 22.5]\x1b[0m';
    console.log(`  - Node.js 运行时:  ${report.runtime.node.version} (${report.runtime.node.arch}) ${nodeStatus}`);
    console.log(`  - 宿主操作系统:    Windows (${report.runtime.os.hostname || 'LocalHost'})`);
    console.log(`  - 物理局域网 IPv4: ${report.network.lanIps.join(', ') || '仅回环 127.0.0.1'}`);
    console.log(`  - 首选配对地址:    ws://${report.network.primaryLanIp}:${report.services.androidWs.port}/android\n`);

    // 2. 核心端口探测 (6190/6191/6192/6199/6185)
    console.log('\x1b[1m[2] 核心服务端口主动探测:\x1b[0m');
    const svcs = report.services;
    const formatSvc = (name, item) => {
      const mark = item.listening ? '\x1b[32m[ ONLINE  ]\x1b[0m' : '\x1b[31m[ OFFLINE ]\x1b[0m';
      const portStr = `:${item.port}`.padEnd(8);
      console.log(`  - ${mark} ${name.padEnd(20)} 端口 ${portStr} (${item.desc})`);
    };

    const gatewayEnabled = process.env.GATEWAY_ENABLED !== 'false';
    formatSvc('Bridge Web 控制台', svcs.bridgeDashboard);
    formatSvc('Android WS 网关', svcs.androidWs);
    formatSvc('Bridge 出站队列', svcs.gatewayOutbound);
    formatSvc('Muse Bridge (OneBot)', svcs.hermesGateway);
    if (gatewayEnabled) {
      formatSvc('Pi-Wx-Gateway', svcs.astrbot);
    } else {
      console.log('  - \x1b[36m[ SKIPPED ]\x1b[0m Pi-Wx-Gateway        端口 :6185    (已配置 GATEWAY_ENABLED=false，纯 Muse 模式)');
    }
    console.log('');

    // 3. 托管进程状态
    console.log('\x1b[1m[3] 本地托管进程 (data/run/feagle-local.json):\x1b[0m');
    if (existsSync(STATE_FILE)) {
      const st = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
      const supAlive = isPidAlive(st.supervisorPid);
      console.log(`  - Supervisor PID ${st.supervisorPid}: ${supAlive ? '\x1b[32mRUNNING\x1b[0m' : '\x1b[33mEXITED\x1b[0m'} (daemon=${Boolean(st.daemonMode)})`);
      for (const s of st.services || []) {
        const alive = isPidAlive(s.pid);
        console.log(`  - ${s.name.padEnd(18)} PID ${String(s.pid || '-').padEnd(8)} ${alive ? '\x1b[32mRUNNING\x1b[0m' : '\x1b[31mSTOPPED\x1b[0m'} (restarts=${s.restarts || 0})`);
      }
    } else {
      console.log('  - \x1b[90m未检测到托管状态文件（服务未启动或外部手动启动）\x1b[0m');
    }
    console.log('');

    // 4. 三星平板连接状态
    console.log('\x1b[1m[4] 三星平板 (Android Hook) 连接状态:\x1b[0m');
    const devColor = report.device.hookConnected ? '\x1b[32m' : '\x1b[33m';
    console.log(`  - 设备状态:   ${devColor}${report.device.status}\x1b[0m (hookConnected=${report.device.hookConnected})`);
    console.log(`  - 微信账号:   ${report.device.wechatAccount}`);
    console.log(`  - 设备 ID:    ${report.device.deviceIdMasked}`);
    console.log(`  - 最近心跳:   ${report.device.lastHeartbeatAt || '--'}\n`);

    // 5. Windows 防火墙与开机自启守护
    console.log('\x1b[1m[5] Windows 安全与常驻守护:\x1b[0m');
    const fw = queryWindowsFirewall();
    if (fw.rules.length > 0) {
      console.log(`  - 局域网防火墙规则: \x1b[32m已配置 (${fw.rules.length} 条 FEAGLE-Gateway-LAN 规则)\x1b[0m`);
    } else {
      console.log('  - 局域网防火墙规则: \x1b[33m未配置（运行 .\\feagle.cmd firewall apply 应用局域网限定规则）\x1b[0m');
    }
    const task = queryScheduledTask();
    if (task) {
      console.log(`  - 开机自启任务计划: \x1b[32m已注册 (${task.TaskName}, State=${task.State})\x1b[0m`);
    } else {
      console.log('  - 开机自启任务计划: \x1b[33m未注册（运行 .\\feagle.cmd daemon install 注册开机自启）\x1b[0m');
    }
    console.log('');

    // 6. Muse 加密中转健康检查
    console.log('\x1b[1m[6] Muse 加密中转健康检查 (Scheme B 零知识密文中转):\x1b[0m');
    const relayUrl = String(process.env.MUSE_RELAY_URL || '').trim().replace(/\/+$/, '');
    let secretsObj = null;
    if (existsSync(MUSE_SECRETS_FILE)) {
      try { secretsObj = JSON.parse(readFileSync(MUSE_SECRETS_FILE, 'utf8')); } catch {}
    }
    const e2eeFp = secretsObj?.e2eePsk ? keyFingerprint(secretsObj.e2eePsk) : '--';
    const hmacFp = secretsObj?.relayHmacKey ? keyFingerprint(secretsObj.relayHmacKey) : '--';
    console.log(`  - 密钥指纹 (前 8 位): E2EE_PSK=${e2eeFp} | RELAY_HMAC=${hmacFp}`);

    let relayHealthy = true;
    if (!relayUrl) {
      console.log('  - 中转状态:         \x1b[33m未配置 MUSE_RELAY_URL（仅本机 127.0.0.1:6198 可用）\x1b[0m');
    } else {
      let localStatus = null;
      if (existsSync(RELAY_STATUS_FILE)) {
        try { localStatus = JSON.parse(readFileSync(RELAY_STATUS_FILE, 'utf8')); } catch {}
      }
      try {
        const pathWithQuery = '/relay/health';
        const sig = secretsObj?.relayHmacKey
          ? signRelayRequest({ hmacKeyHex: secretsObj.relayHmacKey, method: 'GET', pathWithQuery })
          : null;
        const headers = sig ? {
          'X-Relay-Timestamp': sig.timestamp,
          'X-Relay-Client': 'local',
          'X-Relay-Signature': sig.signature,
        } : {};
        const res = await fetch(`${relayUrl}${pathWithQuery}`, {
          headers,
          signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const h = await res.json();
        console.log(`  - 中转连通性:       \x1b[32m[ ONLINE ]\x1b[0m ${relayUrl}`);
        console.log(`  - 队列深度:         inboxPending=${h.depth?.inboxPending ?? 0}, outboxPending=${h.depth?.outboxPending ?? 0}`);
        console.log(`  - 最近轮询成功:     ${localStatus?.lastPollOkAt || h.heartbeats?.local || '--'} (Muse 心跳: ${h.heartbeats?.muse || '--'})`);
      } catch (err) {
        relayHealthy = false;
        console.log(`  - 中转连通性:       \x1b[31m[ OFFLINE ]\x1b[0m ${relayUrl} (${err.message})`);
        console.log(`  - 最近轮询成功:     ${localStatus?.lastPollOkAt || '--'}`);
      }
    }
    console.log('');

    const allCorePortsUp = svcs.bridgeDashboard.listening
      && svcs.androidWs.listening
      && svcs.gatewayOutbound.listening
      && svcs.hermesGateway.listening
      && (!gatewayEnabled || svcs.astrbot.listening);

    const overallOk = allCorePortsUp && verOk && relayHealthy;
    console.log(`总体状态: ${overallOk ? '\x1b[32m[ ALL GREEN - 全部在线 ]\x1b[0m' : '\x1b[33m[ PARTIAL / DEGRADED ]\x1b[0m'}`);
    console.log('\x1b[36m==================================================================\x1b[0m\n');
    if (!overallOk) {
      process.exitCode = 1;
    }
  } catch (err) {
    console.error('\x1b[31m[体检失败]\x1b[0m 无法完成系统体检:', err);
    process.exitCode = 1;
  }
}

main();
