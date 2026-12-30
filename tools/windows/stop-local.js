#!/usr/bin/env node
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const PROJECT_ROOT = resolve(__dirname, '../../');
const STATE_FILE = resolve(PROJECT_ROOT, 'data/run/feagle-local.json');

const C = {
  reset: '\x1b[0m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  cyan: '\x1b[36m',
};

function killPidTree(pid) {
  if (!pid || !Number.isInteger(Number(pid))) return false;
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore', windowsHide: true });
    } else {
      process.kill(Number(pid), 'SIGTERM');
    }
    return true;
  } catch {
    return false;
  }
}

function main() {
  console.log(`${C.cyan}=== FEAGLE-Gateway 停止本地服务栈 ===${C.reset}`);

  if (!existsSync(STATE_FILE)) {
    console.log(`${C.yellow}[提示] 未找到运行状态文件 (${STATE_FILE})，可能当前没有通过 feagle.cmd start 启动的服务。${C.reset}`);
    return;
  }

  let state;
  try {
    state = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
  } catch (err) {
    console.error(`${C.red}[错误] 无法读取状态文件: ${err.message}${C.reset}`);
    return;
  }

  const pidsToKill = [];
  if (Array.isArray(state.services)) {
    for (const svc of state.services) {
      if (svc.pid) pidsToKill.push({ name: svc.name, pid: svc.pid });
    }
  }
  if (state.supervisorPid && state.supervisorPid !== process.pid) {
    pidsToKill.push({ name: 'Supervisor', pid: state.supervisorPid });
  }

  let stopped = 0;
  for (const item of pidsToKill) {
    const ok = killPidTree(item.pid);
    if (ok) {
      stopped++;
      console.log(`  ${C.green}[已停止]${C.reset} ${item.name} (PID: ${item.pid})`);
    } else {
      console.log(`  ${C.yellow}[已退出]${C.reset} ${item.name} (PID: ${item.pid})`);
    }
  }

  try {
    unlinkSync(STATE_FILE);
  } catch {}

  console.log(`${C.green}[完成] 已清理 ${stopped} 个运行中进程，状态文件已移除。${C.reset}`);
}

main();
