# FEAGLE-Gateway Windows 本机特供版部署指南

> 本文档面向 **Windows 本机纯局域网部署 + Muse 桥接** 模式（分支 `windows-local-muse`）。原阿里云 ECS / Docker / systemd 部署脚本（`install.sh`、`同步ECS代码.bat`、`scripts/sync-ecs.bat`、`docker-compose.yml`）已保留但**本机部署不使用**。

---

## 1. 环境要求

| 组件 | 最低要求 | 说明 |
| --- | --- | --- |
| 操作系统 | Windows 10 / 11 (x64) | 内置 PowerShell 5.1+、任务计划程序、Windows Defender 防火墙 |
| Node.js | **>= 22.5.0** | 必须支持原生 `node:sqlite` (`DatabaseSync`) |
| Pi CLI（可选） | `pi`（如 `pi.cmd` 在 `PATH` 中） | 仅 Gateway L2 智能体 `pi --mode rpc` 需要 |
| 网络环境 | 电脑与三星平板位于**同一局域网** | **严禁公网暴露、端口转发、frp/ngrok 穿透** |

---

## 2. 服务拓扑与端口说明

所有服务仅在本机 Windows 上运行，沿用原端口规划，且严格执行**局域网限定**（禁止 `0.0.0.0` 全网监听）：

| 服务 | 监听地址 | 端口 | 用途 |
| --- | --- | --- | --- |
| Bridge Web 控制台 | `<LAN_IP>` + `127.0.0.1` | **6190** | Vue 3 管理后台、扫码配对、大图流式直拉 (`OutboundImageStore`) |
| Android Hook WS | `<LAN_IP>`（仅物理局域网） | **6191** | 三星平板 LSPosed Agent 长连接 (`/android`) |
| Bridge 出站队列 | `127.0.0.1` | **6192** | Gateway 出站批次序列化与拟人延迟 (`/gw/outbound`) |
| Muse Bridge (OneBot v11) | `127.0.0.1` | **6199** | OneBot v11 反向 WebSocket (`/ws`)，接收 Bridge 消息并写入本地收件箱 |
| Muse Hook API | `127.0.0.1` | **6198** | 供 Muse 侧钩子轮询认领与写回回复（需 Bearer Token） |
| Pi-Wx-Gateway | `127.0.0.1` | **6185** | 四层漏斗网关 + L2 `pi --mode rpc` |

---

## 3. 启动顺序与一键命令

使用根目录入口 `feagle.cmd` 即可完成全套操作（`start-local.js` 会按 `Muse Bridge (6199)` → `Gateway (6185)` → `Bridge (6190/6191/6192)` 顺序拉起，并自动补装依赖与构建）：

```powershell
# 1. 一键启动全套本地服务栈（前台模式，Ctrl+C 安全退出；双击 feagle.cmd start 亦可）
.\feagle.cmd start

# 2. 一键状态体检（检查 Node 版本、5 个核心端口、托管进程、平板连接、防火墙、守护任务）
.\feagle.cmd doctor

# 3. 一键停止全部托管服务
.\feagle.cmd stop
```

---

## 4. 局域网防火墙与固定 IP 配置

### 4.1 局域网限定防火墙（管理员 PowerShell）

```powershell
# 仅放行 Private/Domain 网络中 LocalSubnet 访问 6190 和 6191，并显式阻断 Public 网络访问
.\feagle.cmd firewall apply

# 查看当前 FEAGLE 防火墙规则
.\feagle.cmd firewall status
```

- 内部端口 `6185`、`6192`、`6198`、`6199` 强制绑定 `127.0.0.1`，不放行任何入站规则。
- 自动过滤 Mihomo / Clash / TUN (`198.18.*`)、WSL、Hyper-V 等虚拟网卡，优先绑定物理以太网/WLAN 的私有局域网地址（`192.168.*` / `10.*` / `172.16-31.*`）。

### 4.2 固定局域网 IP 与动态二维码

- **建议固定 IP**：在路由器后台为本机 MAC 地址配置 **DHCP 静态保留**，或在 Windows 网卡 IPv4 属性中设置固定局域网 IP，避免重启路由器后平板地址失效。
- **IP 变化自恢复**：若电脑局域网 IP 发生变化，打开控制台 `http://127.0.0.1:6190` 刷新【扫码配对】页面，后端 `/api/device/pair-code` 会实时检测最新物理局域网 IP 并自动用新 IP 重新生成配对二维码。

---

## 5. 开机自启与崩溃守护（Windows 任务计划程序）

无需安装 Docker 或第三方 NSSM，直接注册 Windows 原生任务计划程序（开机启动 + 登录后启动，进程崩溃自动指数退避拉起，日志自动脱敏并按 10MB 轮转至 `data/logs/*.log`）：

```powershell
# 注册开机自启守护任务 (FEAGLE-Gateway-Local)
.\feagle.cmd daemon install

# 查看守护任务状态
.\feagle.cmd daemon status

# 手动启动 / 停止 / 卸载守护任务
.\feagle.cmd daemon start
.\feagle.cmd daemon stop
.\feagle.cmd daemon uninstall
```

---

## 6. 三星平板配对步骤

1. 确认三星平板与 Windows 电脑连接在**同一个局域网**。
2. 运行 `.\feagle.cmd start` 并确认 `.\feagle.cmd doctor` 核心 5 端口全部 `ONLINE`。
3. 浏览器打开 `http://127.0.0.1:6190`，点击【扫码配对】。
4. 使用平板上的 FEAGLE Agent 扫描二维码（或手动填写 `ws://<本机局域网IP>:6191/android` + Token/配对码）。
5. 配对成功后控制台与 `doctor` 显示设备状态为 `CONNECTED`；断开局域网或执行 `.\feagle.cmd stop` 后，平板会明确报断连，不会假装在线。

---

## 7. Muse 桥使用说明 (`apps/muse-bridge`)

### 7.1 首次绑定主人

```powershell
# 查看一次性绑定码（例如 MUSE-ABCD-1234）
.\feagle.cmd muse bind
```

用**本人微信号**向机器人私聊发送：`/bind MUSE-ABCD-1234`。绑定成功后，主人标识与本机 Hook API Token 仅保存在 `data/muse/muse-secrets.json`（已被 `.gitignore` 忽略，绝不入库）。

### 7.2 权限与安全规则

- **陌生人私聊**：默认丢弃并记录脱敏审计日志。
- **主人私聊分级**：查询类直接进入收件箱供 Muse 认领；执行类（改文件、跑命令、发消息给他人）会先要求主人回复 `确认 <4位码>` 后才放行。
- **群聊策略**：默认只读观测；`@` 唤醒仅允许普通问答；群聊发 Shell/文件修改指令一律硬拒绝并记录审计。
- **日志脱敏**：自动抹去 `sk-*`、`ghp_*`、JWT、`Bearer` Token。
- **媒体边界**：图片支持收发（发图复用 `OutboundImageStore` 流式直拉）；文件和语音支持接收落盘至 `data/muse/media/`，发送暂受限于 Android Hook 当前仅实现 `send_text` / `send_image`。

### 7.3 Muse 桥常用命令

```powershell
.\feagle.cmd muse status                  # 查看绑定状态与收/发件箱统计
.\feagle.cmd muse inbox                   # 查看最近收件箱结构化事件
.\feagle.cmd muse reply <chatId> <文本>   # 向指定会话写入一条模拟回复
```

---

## 8. 运维脚本 Windows 适配清单

| 原脚本 | Windows 处理方式 | 说明 |
| --- | --- | --- |
| `scripts/check-secrets.sh` | 新增 `scripts/check-secrets.ps1` (`.\feagle.cmd secrets`) | 本机提交前密钥与敏感文件门禁 |
| `scripts/backup-pack.sh` | 新增 `scripts/backup-pack.ps1` (`.\feagle.cmd backup`) | 本机脱敏 zip 备份 |
| `install.sh` | 保留并标注本机不用 | Linux/Docker ECS 一键安装脚本 |
| `同步ECS代码.bat` / `scripts/sync-ecs.bat` | 保留并标注本机不用 | 阿里云 ECS Git 同步脚本 |
| `docker-compose.yml` | 保留并标注本机不用 | Docker 容器编排配置 |
| `scripts/auto-mirror.sh` | 跳过（本机不用） | Linux 容器镜像源测速脚本 |
| `scripts/package-release.sh` | 跳过（本机不用） | Linux/CI 发版打包脚本 |
| `scripts/test-shell.sh` | 跳过（本机不用） | Bash 语法检查脚本 |

---

## 9. 故障排查

1. **`doctor` 提示 Node 版本不足**：升级至 Node.js >= 22.5.0（`node -v` 验证）。
2. **平板扫不到或连不上 `6191`**：
   - 确认电脑与平板在同一局域网（且路由器未开启 AP 隔离）。
   - 确认 Windows 当前网络配置为**专用网络（Private）**，并已以管理员运行 `.\feagle.cmd firewall apply`。
   - 检查 `doctor` 输出的首选局域网 IP 是否与平板所连网段一致（多网卡场景可在 `.env` 中显式指定 `BOT_DASHBOARD_HOST` 和 `ANDROID_WS_HOST`）。
3. **Gateway L2 `pi --mode rpc` 启动失败**：确认 `where pi` 能找到 `pi.cmd` / `pi.exe`，或在 `.env` 中设置 `PI_BIN` 为完整路径。
4. **查看实时日志**：检查 `data/logs/bridge.log`、`data/logs/gateway.log`、`data/logs/muse-bridge.log`。
