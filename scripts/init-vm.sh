#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"

NO_REBOOT=0
OFFLINE_INIT=0

usage() {
  cat <<'EOF'
用法: init-vm.sh [选项]
  --no-reboot   写入静态 IP 后不自动重启，仅打印提示（便于人工二次核对）
  --offline     离线初始化模式：导入 offline/ 离线资产后跳过联网拉取订阅与规则集（需已预置 primary.yaml 与 ruleset）
  -h, --help    显示帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-reboot)
      NO_REBOOT=1
      ;;
    --offline)
      OFFLINE_INIT=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      log_error "未知参数: $1"
      usage
      exit 1
      ;;
  esac
  shift
done

configure_kernel_and_dns_port() {
  log_info "配置内核模块与 sysctl 网络调优参数..."
  modprobe tun >/dev/null 2>&1 || true
  printf 'tun\n' > /etc/modules-load.d/slipstream-tun.conf

  cat > /etc/sysctl.d/99-slipstream.conf <<'EOF'
net.ipv4.ip_forward = 1
net.ipv4.conf.all.send_redirects = 0
net.ipv4.conf.default.send_redirects = 0
net.ipv4.conf.all.rp_filter = 0
net.ipv4.conf.default.rp_filter = 0
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
EOF

  if [[ "${IPV6_ENABLE}" == "true" ]]; then
    printf 'net.ipv6.conf.all.forwarding = 1\n' >> /etc/sysctl.d/99-slipstream.conf
  fi

  sysctl --system >/dev/null

  if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files systemd-resolved.service >/dev/null 2>&1; then
    if systemctl is-active --quiet systemd-resolved || systemctl is-enabled --quiet systemd-resolved 2>/dev/null; then
      log_info "停止并禁用占用 53 端口的 systemd-resolved..."
      systemctl disable --now systemd-resolved >/dev/null 2>&1 || true
    fi
  fi

  if command -v ss >/dev/null 2>&1; then
    local port53_holders
    port53_holders="$(ss -tulnp 2>/dev/null | grep -E ':53[[:space:]]' | grep -v 'mihomo' || true)"
    if [[ -n "$port53_holders" ]]; then
      log_error "检测到宿主机 53 端口已被其他进程占用，请先释放后再运行："
      printf '%s\n' "$port53_holders" >&2
      return 1
    fi
  fi
}

install_dependencies_and_docker() {
  log_info "安装基础依赖包..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq curl git jq gettext-base ca-certificates gnupg dnsutils iproute2 python3 unzip

  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    log_info "检测到 Docker Engine 与 Compose 插件已安装，跳过安装。"
    systemctl enable --now docker >/dev/null 2>&1 || true
    return 0
  fi

  log_info "安装 Docker Engine 与 docker-compose-plugin (源: ${DOCKER_APT_MIRROR})..."
  install -m 0755 -d /etc/apt/keyrings
  local -a curl_args=(-fsSL --connect-timeout 10 --max-time 30)
  if [[ -n "${SUB_FETCH_PROXY}" ]]; then
    curl_args+=(-x "${SUB_FETCH_PROXY}")
  fi

  # shellcheck source=/dev/null
  local distro_id version_codename
  distro_id="$(. /etc/os-release && echo "${ID:-debian}")"
  version_codename="$(. /etc/os-release && echo "${VERSION_CODENAME:-bookworm}")"

  curl "${curl_args[@]}" "${DOCKER_APT_MIRROR}/linux/${distro_id}/gpg" | gpg --dearmor --yes -o /etc/apt/keyrings/docker.gpg
  chmod a+r /etc/apt/keyrings/docker.gpg

  local arch
  arch="$(dpkg --print-architecture)"
  cat > /etc/apt/sources.list.d/docker.list <<EOF
deb [arch=${arch} signed-by=/etc/apt/keyrings/docker.gpg] ${DOCKER_APT_MIRROR}/linux/${distro_id} ${version_codename} stable
EOF

  apt-get update -qq
  apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-compose-plugin
  systemctl enable --now docker
}

import_offline_bundle() {
  local offline_dir="${SLIPSTREAM_ROOT}/offline"
  if [[ ! -d "$offline_dir" ]]; then
    return 0
  fi

  local img_file
  if [[ -d "${offline_dir}/images" ]]; then
    for img_file in "${offline_dir}/images/"*.tar "${offline_dir}/images/"*.tar.gz "${offline_dir}/images/"*.tgz; do
      [[ -f "$img_file" ]] || continue
      log_info "检测到离线镜像包，正在导入: $(basename "$img_file")..."
      docker load -i "$img_file"
    done
  fi

  local src_file dst_file
  if [[ -d "${offline_dir}/ruleset" ]]; then
    for src_file in "${offline_dir}/ruleset/"*.mrs; do
      [[ -s "$src_file" ]] || continue
      dst_file="${SLIPSTREAM_ROOT}/runtime/ruleset/$(basename "$src_file")"
      if [[ ! -s "$dst_file" ]]; then
        cp -f "$src_file" "$dst_file"
        log_info "已预置离线规则集: $(basename "$src_file")"
      fi
    done
  fi

  if [[ -d "${offline_dir}/providers" ]]; then
    for src_file in "${offline_dir}/providers/"*.yaml; do
      [[ -s "$src_file" ]] || continue
      dst_file="${SLIPSTREAM_ROOT}/runtime/providers/$(basename "$src_file")"
      if [[ ! -s "$dst_file" ]]; then
        cp -f "$src_file" "$dst_file"
        log_info "已预置离线订阅缓存: $(basename "$src_file")"
      fi
    done
  fi
}

start_containers_and_wait() {
  log_info "拉起 Slipstream 容器..."
  docker_compose up -d

  local elapsed=0
  local timeout=60
  while [[ "$elapsed" -lt "$timeout" ]]; do
    local health_status=""
    health_status="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}none{{end}}' slipstream-core 2>/dev/null || echo "missing")"
    if [[ "$health_status" == "healthy" ]]; then
      log_info "slipstream-core 容器健康检查通过。"
      return 0
    fi
    if curl -fsS --connect-timeout 2 --max-time 3 -H "Authorization: Bearer ${API_SECRET}" "http://127.0.0.1:${API_PORT}/version" >/dev/null 2>&1; then
      log_info "slipstream-core API 已就绪。"
      return 0
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done

  log_error "等待 slipstream-core 就绪超时 (${timeout}s)，最近容器日志如下："
  docker_compose logs --tail=50 slipstream-core >&2 || true
  return 1
}

install_systemd_units() {
  log_info "安装并启用 systemd 服务与定时任务..."
  local unit_name src dst line
  for unit_name in \
    slipstream-admin.service \
    slipstream-update.service \
    slipstream-update.timer \
    slipstream-health.service \
    slipstream-health.timer \
    slipstream-check-update.service \
    slipstream-check-update.timer; do
    src="${SLIPSTREAM_ROOT}/systemd/${unit_name}"
    dst="/etc/systemd/system/${unit_name}"
    : > "${dst}.tmp"
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line//__SLIPSTREAM_ROOT__/${SLIPSTREAM_ROOT}}"
      printf '%s\n' "$line" >> "${dst}.tmp"
    done < "$src"
    mv -f "${dst}.tmp" "$dst"
    chmod 644 "$dst"
  done

  systemctl daemon-reload
  systemctl enable --now slipstream-admin.service slipstream-update.timer slipstream-health.timer slipstream-check-update.timer
}

configure_static_network() {
  local iface
  iface="$(ip -o -4 route show to default | awk '{print $5}' | head -n1 || true)"
  if [[ -z "$iface" ]]; then
    log_error "无法自动探测默认路由网卡，请检查网络接口配置。"
    return 1
  fi

  if [[ ! -f /etc/network/interfaces ]] && { ls /etc/netplan/*.yaml >/dev/null 2>&1 || systemctl is-active --quiet systemd-networkd 2>/dev/null; }; then
    log_warn "检测到当前系统可能使用 netplan 或 systemd-networkd（非传统 ifupdown）。"
    log_warn "为避免误写导致断网，请手动将网卡 ${iface} 配置为静态 IP ${VM_STATIC_IP}、网关 ${VM_GATEWAY}、DNS ${VM_HOST_DNS}。"
    return 0
  fi

  local interfaces_file="/etc/network/interfaces"
  local orig_backup="/etc/network/interfaces.orig-dhcp"
  if [[ -f "$interfaces_file" && ! -f "$orig_backup" ]]; then
    cp -f "$interfaces_file" "$orig_backup"
  fi

  local tmp_if="/tmp/slipstream.interfaces.$$"
  cat > "$tmp_if" <<EOF
# Managed by Slipstream init-vm.sh
source /etc/network/interfaces.d/*

auto lo
iface lo inet loopback

auto ${iface}
iface ${iface} inet static
    address ${VM_STATIC_IP}
    gateway ${VM_GATEWAY}
EOF

  local tmp_resolv="/tmp/slipstream.resolv.conf.$$"
  cat > "$tmp_resolv" <<EOF
# Managed by Slipstream init-vm.sh (Do NOT point to 127.0.0.1)
nameserver ${VM_HOST_DNS}
nameserver ${VM_GATEWAY}
EOF

  local if_same=0
  local resolv_same=0
  if [[ -f "$interfaces_file" ]] && cmp -s "$tmp_if" "$interfaces_file"; then
    if_same=1
  fi
  if [[ ! -L /etc/resolv.conf && -f /etc/resolv.conf ]] && cmp -s "$tmp_resolv" /etc/resolv.conf; then
    resolv_same=1
  fi

  if [[ "$if_same" -eq 1 && "$resolv_same" -eq 1 ]]; then
    rm -f "$tmp_if" "$tmp_resolv"
    log_info "静态网络与 DNS 已处于目标状态 (${VM_STATIC_IP} via ${iface})，无需重启。"
    return 0
  fi

  if [[ -f "$interfaces_file" ]]; then
    cp -f "$interfaces_file" "${interfaces_file}.bak.$(date '+%Y%m%d-%H%M%S')"
  fi
  mv -f "$tmp_if" "$interfaces_file"
  chmod 644 "$interfaces_file"

  rm -f /etc/resolv.conf
  mv -f "$tmp_resolv" /etc/resolv.conf
  chmod 644 /etc/resolv.conf

  local static_ip_only="${VM_STATIC_IP%/*}"
  cat >&2 <<EOF

====================================================================
Slipstream 初始化完成！
静态 IP 已写入 (${iface}): ${VM_STATIC_IP} (网关: ${VM_GATEWAY})
重启后请使用新地址登录: ssh <user>@${static_ip_only}
管理控制台 (配机场/规则): http://${static_ip_only}:${ADMIN_PORT}
metacubexd 节点面板:     http://${static_ip_only}:${WEBUI_PORT}

如因 IP/网关填错导致 SSH 失联，可通过 Unraid VNC 控制台执行救砖:
  cp /etc/network/interfaces.orig-dhcp /etc/network/interfaces && reboot
====================================================================
EOF

  if [[ "$NO_REBOOT" -eq 1 ]]; then
    log_info "已传入 --no-reboot，请人工核对 /etc/network/interfaces 后执行 reboot 使静态 IP 生效。"
    return 0
  fi

  local i
  for i in 5 4 3 2 1; do
    printf '系统将在 %s 秒后自动重启...\n' "$i" >&2
    sleep 1
  done
  reboot
}

main() {
  require_root
  chmod +x "${SLIPSTREAM_ROOT}/scripts/"*.sh "${SLIPSTREAM_ROOT}/scripts/lib/"*.sh 2>/dev/null || true
  load_env
  validate_env vm
  chmod 600 "${SLIPSTREAM_ROOT}/.env"

  configure_kernel_and_dns_port
  install_dependencies_and_docker

  mkdir -p "${SLIPSTREAM_ROOT}/runtime/backups" "${SLIPSTREAM_ROOT}/runtime/providers" "${SLIPSTREAM_ROOT}/runtime/ruleset"
  import_offline_bundle

  if [[ "$OFFLINE_INIT" -eq 1 ]]; then
    "${SLIPSTREAM_ROOT}/scripts/update.sh" --init --skip-fetch
  else
    "${SLIPSTREAM_ROOT}/scripts/update.sh" --init
  fi

  start_containers_and_wait
  install_systemd_units
  configure_static_network
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
