# Slipstream

面向 Debian 虚拟机（如 Unraid / PVE VM）的容器化 **mihomo 旁路由（透明网关）** 部署与自动化运维方案。

核心目标：**配置变更零风险、国内解析防雪崩、海外链路自愈、故障可观测与一键救砖。**

---

## 核心特性

- **双容器精简架构**：`mihomo`（`host` 网络 + TUN 透明代理 + fake-ip DNS）搭配 `metacubexd` WebUI，日志自动轮转，容器内置健康检查。
- **安全原子更新流水线 (`scripts/update.sh`)**：
  - 独立 staging 目录渲染模板与拉取订阅/规则集；
  - 通过 `docker run --rm --network none mihomo -t` 离线静态预检，校验不通过直接拦截，现网配置零影响；
  - 自动轮转保留最近 5 份历史配置，API 热重载失败时自动回滚并告警。
- **两级健康巡检与自愈闭环 (`scripts/healthcheck.sh`)**：
  - **DNS 防雪崩检查**：每 2 分钟拨测本机 53 端口国内域名（`fake-ip-filter` 内），异常时按冷却策略自动重启核心容器；
  - **代理出站自愈**：连续失败达到阈值后，自动在主/备订阅策略组（`Auto-Primary` / `Auto-Backup`）间切换或触发重新测速，并支持告警去重与恢复通知。
- **多渠道告警 (`scripts/lib/notify.sh`)**：内置 Telegram（先走本地代理再回退直连）、Bark、Webhook（自动适配飞书、企业微信、钉钉及通用 JSON）。
- **一键 VM 初始化与救砖保护 (`scripts/init-vm.sh`)**：自动配置内核转发/BBR、释放 53 端口、安装 Docker、部署 systemd 定时任务、写入静态 IP 并备份 `/etc/network/interfaces.orig-dhcp`。

---

## 目录结构

```text
Slipstream/
├── .env.example                    # 环境变量模板
├── docker-compose.yml              # slipstream-core (mihomo) + slipstream-ui (metacubexd)
├── config/
│   ├── config.template.yaml        # mihomo 配置模板（TUN / fake-ip / 主备策略组 / mrs 规则集）
│   └── custom-rules.yaml           # 用户高优先级自定义规则
├── scripts/
│   ├── init-vm.sh                  # Debian VM 一键初始化脚本
│   ├── update.sh                   # 订阅与规则集同步、预检、原子更新与热重载
│   ├── healthcheck.sh              # 健康检查与自愈脚本
│   ├── status.sh                   # 运行状态与连通性一键诊断
│   ├── rollback.sh                 # 历史配置备份查看与手动回滚
│   ├── pack-release.sh             # 生成自带离线镜像与规则集的 zip 部署包
│   └── lib/
│       ├── common.sh               # 公共日志、环境加载、参数校验与排他锁
│       └── notify.sh               # 多渠道告警通知模块
├── systemd/
│   ├── slipstream-health.{service,timer}   # 每 2 分钟执行健康检查
│   └── slipstream-update.{service,timer}   # 每 6 小时同步订阅与规则集
├── tests/
│   └── test_suite.sh               # 离线单元测试与端到端模拟测试套件
└── runtime/                        # 运行时目录（git 忽略，存放 config.yaml/backups/providers/ruleset）
```

---

## 快速部署

### 1. 环境准备

- 推荐系统：**Debian 12 (Bookworm)** 最小化安装 VM（建议 2 vCPU / 1–2 GB RAM，网卡模式为桥接 `br0`）。
- 提前在主路由规划一个避开 DHCP 地址池的静态 IP（例如 `192.168.1.2/24`）。

### 2. 拉取代码并配置 `.env`

```bash
git clone <your-repo-url> /opt/slipstream
cd /opt/slipstream
cp .env.example .env
chmod 600 .env
```

编辑 `.env`，重点填写以下必填项：

| 变量 | 说明 | 示例 |
| :--- | :--- | :--- |
| `VM_STATIC_IP` | VM 静态 IP（CIDR 格式，避开主路由 DHCP 池） | `192.168.1.2/24` |
| `VM_GATEWAY` | 主路由 LAN IP | `192.168.1.1` |
| `VM_HOST_DNS` | VM 自身解析用 DNS（**严禁填 `127.0.0.1`**，确保代理崩溃时 VM 仍能自救） | `223.5.5.5` |
| `API_SECRET` | mihomo API 强密钥（不能以 `change_me` 开头，不能含引号/反斜杠/空格） | `openssl rand -hex 16` |
| `SUB_URL_PRIMARY` | 主机场订阅链接（支持 Clash/mihomo 格式） | `https://...` |
| `SUB_URL_BACKUP` | 备用机场订阅链接（可选，配置后自动启用 `Auto-Backup` 主备自愈） | 留空或 `https://...` |
| `DOCKER_APT_MIRROR` | Docker CE APT 安装源（中国大陆默认阿里云镜像；海外可改为 `https://download.docker.com`） | `https://mirrors.aliyun.com/docker-ce` |
| `SUB_FETCH_MODE` | 订阅/规则集拉取方式：`auto` / `direct` / `proxy` | `auto` |
| `SUB_FETCH_PROXY` | 拉取用外部代理（可选，首次部署若无法直连 GitHub/机场可填写） | `http://192.168.1.10:7890` |
| `NOTIFY_TYPE` | 告警渠道：`none` / `telegram` / `bark` / `webhook` | `bark` |

> **提示**：如国内环境直连 GitHub 下载 `.mrs` 规则集不稳定，可将 `RULESET_BASE` 替换为可用的加速镜像前缀。

### 3. 一键初始化 VM

```bash
# 推荐首次先加 --no-reboot，核对 /etc/network/interfaces 无误后再手动 reboot
sudo ./scripts/init-vm.sh --no-reboot
```

核对静态网络配置无误后重启：

```bash
cat /etc/network/interfaces
sudo reboot
```

### 4. 配置局域网设备 / 主路由接入

重启后通过新静态 IP 登录 VM，确认状态正常后，按需选择以下两种接入方式之一：

- **单设备测试（推荐先验证）**：在手机/电脑上手动将网关与 DNS 均设为 `<VM_STATIC_IP>`（如 `192.168.1.2`）。
- **全屋透明代理**：在主路由 DHCP 设置中，将默认网关与主 DNS 均指向 `<VM_STATIC_IP>`。
  - 若开启 `IPV6_ENABLE=true`，请确认主路由已通过 RA/DHCPv6 正确分配路由/DNS，否则建议保持 `IPV6_ENABLE=false`。

### 5. 访问 WebUI 面板

浏览器访问 `http://<VM_STATIC_IP>:<WEBUI_PORT>`（默认 `8080`），在 metacubexd 中填入：
- **后端地址**：`http://<VM_STATIC_IP>:<API_PORT>`（默认 `9090`）
- **Secret**：`.env` 中的 `API_SECRET`

---

## 中国大陆网络离线 Zip 部署指南（推荐）

如果目标 Debian VM 位于中国大陆纯直连网络（无法直连 Docker Hub / GHCR / GitHub），可在任意可访问外网的电脑（macOS / Linux）上先打一个自带离线镜像与规则集的 zip 包，再上传至 VM 解压部署：

### 1. 获取离线部署 zip 包（两种方式任选）

- **方式 A（推荐）：直接从 GitHub Releases 下载**
  - 在仓库页面进入 **Releases**，下载对应架构的 `slipstream-bundle-amd64.zip`（或 `arm64`）及 `SHA256SUMS.txt`；
  - 推送 `v*` 标签（如 `git tag v1.0.0 && git push origin v1.0.0`）或在 GitHub Actions 手动运行 **Build & Publish Offline Release** 即可自动云端打包并更新 Release。

- **方式 B：在本地有外网环境的电脑自行打包**

```bash
# 默认按 linux/amd64 拉取镜像并下载 6 个 .mrs 规则集，输出到 dist/slipstream-bundle-amd64.zip
./scripts/pack-release.sh

# 如目标 VM 为 ARM64，或希望一并打入已下载的主订阅（可选）：
./scripts/pack-release.sh --platform linux/arm64 --primary-sub ./primary.yaml
```

> 打包过程会自动排除 `.env`、`.git` 与 `runtime/`，不会泄露敏感配置。

### 2. 上传至 Debian VM 并解压初始化

```bash
scp dist/slipstream-bundle-amd64.zip <user>@<vm-ip>:/tmp/
ssh <user>@<vm-ip>

sudo apt-get update && sudo apt-get install -y unzip
sudo unzip /tmp/slipstream-bundle-amd64.zip -d /opt
cd /opt/slipstream
cp .env.example .env && chmod 600 .env
# 编辑 .env 填入静态 IP、API_SECRET、SUB_URL_PRIMARY 等
nano .env

# 一键初始化：自动走国内源装 Docker、docker load 离线镜像、导入离线规则集
sudo ./scripts/init-vm.sh --no-reboot
# 若已打入 offline/providers/primary.yaml 且想全程跳过首次联网拉取：
# sudo ./scripts/init-vm.sh --no-reboot --offline
```

核对 `/etc/network/interfaces` 无误后执行 `sudo reboot` 即可。

---

## 日常运维命令

```bash
# 1. 查看整体运行状态（容器、策略组、即时 DNS/代理探测、定时任务、历史备份）
./scripts/status.sh
./scripts/status.sh --no-probe          # 跳过网络探测，快速查看本地状态

# 2. 手动更新订阅与规则集（自动预检与热重载）
sudo ./scripts/update.sh
sudo ./scripts/update.sh --force        # 强制重载配置
sudo ./scripts/update.sh --skip-fetch   # 仅修改 custom-rules.yaml 后快速生效

# 3. 查看或手动回滚历史配置
./scripts/rollback.sh --list            # 列出所有历史备份
sudo ./scripts/rollback.sh --dry-run 1  # 仅对第 1 份备份执行 mihomo -t 预检
sudo ./scripts/rollback.sh 1            # 回滚至最新备份并热重载

# 4. 测试告警通知通道
./scripts/lib/notify.sh info "测试通知" "Slipstream 告警通道连通性测试"

# 5. 查看 systemd 定时任务与日志
systemctl list-timers 'slipstream-*'
journalctl -u slipstream-health.service -n 50 --no-pager
journalctl -u slipstream-update.service -n 50 --no-pager
```

---

## 自定义规则

编辑 [config/custom-rules.yaml](config/custom-rules.yaml)，每行一条以 `- ` 开头（自动注入到 `rules:` 最高优先级位置），保存后执行：

```bash
sudo ./scripts/update.sh --skip-fetch
```

---

## 故障排查与救砖

1. **静态 IP 写错导致 SSH 失联**：
   通过宿主机（如 Unraid / PVE）的 VNC 控制台登录 VM，执行还原：
   ```bash
   sudo cp /etc/network/interfaces.orig-dhcp /etc/network/interfaces && sudo reboot
   ```
2. **容器启动失败或 53 端口被占用**：
   ```bash
   sudo ss -tulnp | grep ':53 '
   docker compose logs --tail=100 slipstream-core
   ```
3. **测试套件验证（开发/修改脚本后）**：
   ```bash
   bash tests/test_suite.sh
   ```
