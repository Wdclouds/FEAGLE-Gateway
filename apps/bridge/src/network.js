import os from 'node:os';

const VIRTUAL_ADAPTER_RE = /(mihomo|clash|sing-box|wireguard|tailscale|zerotier|vethernet|wsl|docker|hyper-v|vmware|virtualbox|loopback|tap|tun|utun|vpn|npcap)/i;

/**
 * 判断 IPv4 地址是否为标准 RFC1918 私有局域网地址
 * (10.0.0.0/8, 172.16.0.0/12, 192.168.0.0/16)
 */
export function isPrivateLanIp(ip) {
  if (typeof ip !== 'string') return false;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return false;
  }
  const [a, b] = parts;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

/**
 * 获取本机局域网 IPv4 列表（自动排除回环、APIPA 169.254.*、代理 TUN 198.18.* 等虚拟网卡，
 * 物理以太网/WLAN 排在前面）。
 */
export function getLanInterfaces() {
  const nets = os.networkInterfaces();
  const physical = [];
  const secondary = [];

  for (const [name, entries] of Object.entries(nets)) {
    for (const info of entries || []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      if (!isPrivateLanIp(info.address)) continue;

      const item = {
        name,
        address: info.address,
        netmask: info.netmask || '255.255.255.0',
        cidr: info.cidr || `${info.address}/24`,
        isVirtual: VIRTUAL_ADAPTER_RE.test(name),
      };

      if (item.isVirtual) {
        secondary.push(item);
      } else {
        physical.push(item);
      }
    }
  }

  return [...physical, ...secondary];
}

export function getLanIps() {
  return getLanInterfaces().map((item) => item.address);
}

/**
 * 计算服务绑定的安全局域网地址：
 * - Windows 本机特供版默认禁止 0.0.0.0 / :: 全网暴露（除非显式设置 FEAGLE_ALLOW_ALL_INTERFACES=true）
 * - 优先使用用户显式指定的私有局域网 IP 或 127.0.0.1
 * - 否则自动选择首选物理局域网 IP；无局域网时退回 127.0.0.1
 */
export function resolveLanBindHost(configuredHost = '', { serviceName = 'service' } = {}) {
  const raw = String(configuredHost || '').trim();
  const allowAll = process.env.FEAGLE_ALLOW_ALL_INTERFACES === 'true';

  if (raw && raw !== '0.0.0.0' && raw !== '::') {
    if (raw === '127.0.0.1' || raw === 'localhost' || isPrivateLanIp(raw)) {
      return raw === 'localhost' ? '127.0.0.1' : raw;
    }
    if (!allowAll) {
      const fallback = getLanIps()[0] || '127.0.0.1';
      console.warn(
        `[Network] ${serviceName} 拒绝绑定非局域网地址 "${raw}"，已自动回退到局域网地址 ${fallback}`,
      );
      return fallback;
    }
    return raw;
  }

  if (allowAll && (raw === '0.0.0.0' || raw === '::')) {
    return raw;
  }

  const lanIps = getLanIps();
  const selected = lanIps[0] || '127.0.0.1';
  if (raw === '0.0.0.0' || raw === '::') {
    console.warn(
      `[Network] ${serviceName} 已禁止 0.0.0.0 全网监听（局域网限定模式），自动绑定到 ${selected}`,
    );
  }
  return selected;
}
