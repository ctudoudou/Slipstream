# Slipstream

[![Release](https://img.shields.io/github/v/release/ctudoudou/Slipstream?style=flat-square&color=1677ff)](https://github.com/ctudoudou/Slipstream/releases)
[![CI](https://img.shields.io/github/actions/workflow/status/ctudoudou/Slipstream/ci.yml?style=flat-square&label=tests)](https://github.com/ctudoudou/Slipstream/actions)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg?style=flat-square)](LICENSE)

面向 Debian 虚拟机（Unraid / PVE / ESXi）的容器化 **mihomo 透明旁路由网关**、**内网 HTTPS 反代** 与 **一体化可视化运维平台**。

核心理念：**零外部运行依赖、配置变更零风险、国内解析防雪崩、海外链路自愈、内网域名免绕公网直达。**

---

## 核心特性

### 1. 现代化 Web 管理控制台（Ant Design v5 + Python 3 零依赖 + SQLite）
- **零外部运行时依赖**：后端 `webui/server.py` 仅使用 Python 3 标准库 + SQLite（`runtime/slipstream.db`）+ Gzip 压缩，前端产物预编译随仓库与离线包发布，Debian VM 无需安装 Node.js 或 pip 包。
- **状态总览与审计**：实时展示容器健康、策略组一键切换、即时 DNS/代理延迟拨测、最近操作审计日志与一键自更新。
- **多机场订阅管理**：SQLite 持久化支持任意数量机场，内置订阅内容校验、节点协议统计、耗时测速、流量信息解析与优先级排序。

### 2. 精细化分流、节点画像与智能路径竞速
- **节点画像与解锁矩阵**：自动识别节点地区、家宽/机房 IP 类型、IPLC/IEPL/CN2 专线属性与流量倍率，支持真实出口 IP/ISP 探测与 AI/流媒体解锁检测。
- **多维区域组与业务服务分流**：预置香港、日本、新加坡、美国、台湾、欧洲等区域策略组，支持按机场来源、IP 类型、线路类型、倍率上限筛选；预置 AI / YouTube / Netflix / Telegram / GitHub / Google / Apple 分流。
- **自定义规则可视化编辑与体检修复**：支持基础策略、`🇭🇰 香港` / `🇯🇵 日本` 等区域转发组、机场自动组与业务服务组分组搜索选择，表格行内一键切换策略，内置规则体检修复与命中预览。
- **智能路径竞速建模（省流优先）**：对灰区域名并发实测直连 vs 多区域代理 TTFB 与可用率，按成本感知评分模型自动判断「是否需要走机场」，支持一键采纳优化规则。
- **内置 PT/BT 兜底直连**：内置 Tracker/DHT 域名、`fake-ip-filter` 与常用端口兜底直连规则，防止 P2P 流量误走机场。

### 3. 内网域名反代与免端口访问（Split-Horizon DNS + Caddy + mDNS）
- **Cloudflare Tunnel 域名内网直达**：内置按需启停的 `slipstream-caddy`（集成 `caddy-dns/cloudflare`），支持 **Cloudflare DNS-01 自动签发真实 Let's Encrypt HTTPS 证书**（通过本机代理稳定签发，内网转发走 `NO_PROXY` 直连），无 Token 时自动降级本地内部 CA 并支持网页一键下载根证书。
- **自动 Split-Horizon DNS 联动**：启用反代域名后自动注入 mihomo `hosts`、`fake-ip-filter` 与最高优先级 `DIRECT` 规则，局域网内直达本地服务，外网仍走 Cloudflare Tunnel。
- **`.local` 80 端口与内置 mDNS 广播**：一键配置 `http://op.local`（Slipstream 控制台）与 `http://xd.local`（MetaCubeXD 面板），后台零依赖 mDNS 广播器自动响应 `224.0.0.251:5353`，macOS / iPhone / Windows / Android 局域网免端口直达。

### 4. DNS 优化、流量透视与局域网设备守护
- **原生 DNS 优化与去广告**：ARC 缓存算法、加密 DoH/DoQ 上游、内网静态 Hosts、自定义 Fake-IP 排除白名单与 `.mrs` 规则集去广告。
- **代理记录与流量分析**：自动采集并留存最近 500 条代理连接，按服务商（Google / Apple / AI / GitHub / YouTube 等）、Top 网站、来源设备与节点聚合流量，支持代理记录行内一键改分流（含区域组）。
- **设备管理、流量哨兵与 Tailscale**：局域网设备自动发现、别名标注与设备级 `SRC-IP-CIDR` 专属分流；内置异常流量哨兵告警与 Tailscale Exit Node 远程回家管理。

### 5. 生产级运维、离线部署与一键自愈
- **原子更新与离线预检 (`scripts/update.sh`)**：独立 staging 目录渲染，经 `docker run --rm --network none mihomo -t` 静态预检通过后原子替换，自动保留 5 份历史备份并在热重载失败时自动回滚。
- **两级健康巡检 (`scripts/healthcheck.sh`)**：每 2 分钟检查本机 53 端口 DNS 与代理出站连通性，支持重启冷却防震荡与主备机场自动切换。
- **中国大陆离线 Zip 流水线 (`scripts/pack-release.sh`)**：GitHub Actions 自动构建包含离线镜像与 `.mrs` 规则集的 `amd64` / `arm64` 部署包，配合 `scripts/self-update.sh` 支持保留配置与数据库的一键自更新。

---

## 目录结构

```text
Slipstream/
├── .env.example                    # 环境变量模板
├── docker-compose.yml              # slipstream-core (mihomo) + slipstream-ui + slipstream-caddy (profile)
├── VERSION                         # 当前版本号
├── config/
│   ├── config.template.yaml        # mihomo 配置模板（TUN / fake-ip / PT&BT 兜底 / mrs 规则集）
│   └── custom-rules.yaml           # 用户高优先级自定义规则
├── webui/
│   ├── server.py                   # 零依赖 Python 3 管理后端 + mDNS 广播器 + 连接采集器
│   ├── db.py                       # SQLite 数据模型与持久化层
│   ├── frontend/                   # React + Ant Design v5 源码
│   └── dist/                       # 预编译前端静态产物（零 Node.js 部署）
├── scripts/
│   ├── setup.sh                    # 免 vim 命令行配置向导
│   ├── init-vm.sh                  # Debian VM 一键初始化脚本
│   ├── update.sh                   # 模板渲染、订阅/规则集同步、预检、原子更新与热重载
│   ├── ingress-apply.sh            # 内网反代 Caddy 容器启停与热重载
│   ├── healthcheck.sh              # 健康检查与自愈脚本
│   ├── status.sh                   # 运行状态与连通性一键诊断
│   ├── rollback.sh                 # 历史配置备份查看与手动回滚
│   ├── check-update.sh             # Slipstream 与 mihomo 版本更新检查
│   ├── self-update.sh              # 保留数据的一键自更新脚本
│   ├── tailscale-setup.sh          # Tailscale 远程回家 / Exit Node 管理
│   ├── pack-release.sh             # 生成自带离线镜像与规则集的 zip 部署包
│   └── lib/
│       ├── common.sh               # 公共日志、环境加载、参数校验与排他锁
│       └── notify.sh               # 多渠道告警通知模块（Telegram / Bark / Webhook）
├── systemd/                        # systemd 服务与定时器（admin / health / update / check-update）
├── tests/
│   └── test_suite.sh               # 离线单元测试与端到端模拟测试套件（100+ 用例）
└── runtime/                        # 运行时目录（git 忽略，存放 slipstream.db / config.yaml / caddy 等）
```

---

## 快速部署

### 1. 环境准备
- 推荐系统：**Debian 12 (Bookworm)** 最小化安装 VM（建议 2 vCPU / 1–2 GB RAM，网卡桥接模式）。
- 提前在主路由规划一个避开 DHCP 地址池的静态 IP（如 `192.168.1.2/24`）。

### 2. 免 vim 一键配置并启动

```bash
# 方式 1：交互式向导（自动探测当前 IP/网关与随机 API_SECRET，机场订阅可先留空）
sudo ./scripts/setup.sh

# 方式 2：单行命令快速部署（启动后在 Web 控制台填写机场订阅）
sudo ./scripts/setup.sh --ip 192.168.1.2/24 --gateway 192.168.1.1 --yes --apply

# 方式 3：直接带入机场订阅一步到位
sudo ./scripts/setup.sh --ip 192.168.1.2/24 --gateway 192.168.1.1 --sub "https://example.com/sub" --yes --apply
```

核对 `/etc/network/interfaces` 无误后执行 `sudo reboot` 使静态 IP 生效。

<details>
<summary>完整 .env 参数说明</summary>

| 变量 | 说明 | 示例 |
| :--- | :--- | :--- |
| `VM_STATIC_IP` | VM 静态 IP（CIDR 格式，避开主路由 DHCP 池） | `192.168.1.2/24` |
| `VM_GATEWAY` | 主路由 LAN IP | `192.168.1.1` |
| `VM_HOST_DNS` | VM 自身解析用 DNS（**严禁填 `127.0.0.1`**，确保代理崩溃时 VM 仍能自救） | `223.5.5.5` |
| `API_SECRET` | mihomo 与管理控制台共用强密钥（`setup.sh` 自动生成） | `openssl rand -hex 16` |
| `ADMIN_PORT` | Slipstream Web 管理控制台端口 | `8081` |
| `WEBUI_PORT` | MetaCubeXD 节点面板端口 | `8080` |
| `CADDY_IMAGE` | 内网反代容器镜像（含 Cloudflare DNS-01 插件） | `ghcr.io/caddybuilds/caddy-cloudflare:latest` |
| `DOCKER_APT_MIRROR` | Docker CE APT 安装源（大陆默认阿里云镜像） | `https://mirrors.aliyun.com/docker-ce` |
| `SUB_FETCH_MODE` | 订阅/规则集拉取方式：`auto` / `direct` / `proxy` | `auto` |
| `SUB_FETCH_PROXY` | 拉取用外部代理（可选） | `http://192.168.1.10:7890` |
| `RULESET_BASE` | 规则集下载前缀（GitHub 不通时自动回退 jsDelivr） | `https://raw.githubusercontent.com/...` |
| `UPDATE_CHECK_REPO` | 自动更新检查仓库 | `ctudoudou/Slipstream` |
| `AUTO_UPDATE_ENABLE` | 发现新版本后是否每日自动静默更新（`true` / `false`） | `false` |
| `NOTIFY_TYPE` | 告警渠道：`none` / `telegram` / `bark` / `webhook` | `bark` |

</details>

### 3. 登录 Web 控制台与接入局域网
- **Slipstream 管理控制台**：`http://<VM_STATIC_IP>:8081`（使用 `API_SECRET` 登录；启用「内网反代」后也可直接通过 `http://op.local` 80 端口访问）
- **MetaCubeXD 面板**：`http://<VM_STATIC_IP>:8080`（或通过 `http://xd.local`），后端填 `http://<VM_STATIC_IP>:9090` 与 `API_SECRET`
- **设备接入**：先在单台设备上将网关与 DNS 设为 `<VM_STATIC_IP>` 验证无误后，再在主路由 DHCP 中统一下发。

---

## 中国大陆网络离线 Zip 部署指南

1. 从 [GitHub Releases](https://github.com/ctudoudou/Slipstream/releases) 下载对应架构的 `slipstream-bundle-amd64.zip`（或 `arm64`），或在可访问外网的机器上本地执行 `./scripts/pack-release.sh` 打包。
2. 上传至 Debian VM 解压初始化：

```bash
sudo apt-get update && sudo apt-get install -y unzip
sudo unzip /tmp/slipstream-bundle-amd64.zip -d /opt
cd /opt/slipstream
sudo ./scripts/setup.sh --ip 192.168.1.2/24 --gateway 192.168.1.1 --yes --apply
```

---

## 日常运维命令

```bash
# 查看运行状态与即时连通性诊断
./scripts/status.sh
./scripts/status.sh --no-probe

# 手动同步订阅与规则集 / 快速热重载自定义规则
sudo ./scripts/update.sh
sudo ./scripts/update.sh --skip-fetch

# 历史配置备份查看与回滚
./scripts/rollback.sh --list
sudo ./scripts/rollback.sh 1

# 检查版本更新与一键自更新（自动保留 .env / SQLite / 自定义规则）
./scripts/check-update.sh
sudo ./scripts/self-update.sh

# 查看服务与定时任务日志
systemctl status slipstream-admin.service
systemctl list-timers 'slipstream-*'
```

---

## 故障排查与救砖

1. **静态 IP 写错导致 SSH 失联**：通过宿主机 VNC 控制台登录 VM 执行：
   ```bash
   sudo cp /etc/network/interfaces.orig-dhcp /etc/network/interfaces && sudo reboot
   ```
2. **容器异常或 53 / 80 / 443 端口占用**：
   ```bash
   sudo ss -tulnp | grep -E ':(53|80|443) '
   docker compose logs --tail=100 slipstream-core
   docker logs --tail=50 slipstream-caddy
   ```

---

## 开发与测试

```bash
# 前端开发 / 构建（产出至 webui/dist/）
npm --prefix webui/frontend install
npm --prefix webui/frontend run build

# 运行完整离线测试套件（Shell 语法、配置渲染、回滚、自愈、SQLite 与 Web API）
bash tests/test_suite.sh
```

## License

本项目基于 [MIT License](LICENSE) 开源。
