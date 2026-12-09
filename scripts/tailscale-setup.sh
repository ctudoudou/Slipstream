#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"

ACTION="${1:-status}"
shift || true

LAN_CIDR=""
AUTH_KEY=""
EXIT_NODE=1

usage() {
  cat <<'EOF'
用法: tailscale-setup.sh <status|install|up|down> [选项]
  将 Slipstream Debian VM 升级为 Tailscale 远程回家网关（Exit Node + 局域网子网路由）。
  默认强制传入 --accept-dns=false，确保不冲突本机 53 端口 DNS。

选项 (用于 up):
  --lan-cidr <CIDR>   广播的家庭内网网段（例如 192.168.8.0/24；留空自动从 VM_STATIC_IP 推算）
  --auth-key <KEY>    可选：Tailscale Auth Key（免浏览器登录，实现一键上线）
  --no-exit-node      仅广播内网子网路由，不作为出口节点
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --lan-cidr)
      LAN_CIDR="${2:-}"
      shift
      ;;
    --auth-key)
      AUTH_KEY="${2:-}"
      shift
      ;;
    --no-exit-node)
      EXIT_NODE=0
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      shift
      ;;
  esac
  shift || true
done

infer_lan_cidr() {
  if [[ -n "$LAN_CIDR" ]]; then
    printf '%s' "$LAN_CIDR"
    return 0
  fi
  if [[ -n "${VM_STATIC_IP:-}" ]]; then
    local ip="${VM_STATIC_IP%/*}"
    local prefix="${VM_STATIC_IP#*/}"
    if [[ "$prefix" == "24" ]]; then
      printf '%s.0/24' "${ip%.*}"
      return 0
    fi
  fi
  echo ""
}

cmd_status() {
  local installed="false" running="false" backend_state="NotInstalled" ts_ip="" hostname="" auth_url="" exit_node="false" routes=""
  if command -v tailscale >/dev/null 2>&1; then
    installed="true"
    if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet tailscaled 2>/dev/null; then
      running="true"
    fi
    local st_json
    st_json="$(tailscale status --json 2>/dev/null || echo "{}")"
    backend_state="$(printf '%s' "$st_json" | jq -r '.BackendState // "Unknown"' 2>/dev/null || echo "Unknown")"
    ts_ip="$(printf '%s' "$st_json" | jq -r '.TailscaleIPs[0] // ""' 2>/dev/null || echo "")"
    hostname="$(printf '%s' "$st_json" | jq -r '.Self.HostName // ""' 2>/dev/null || echo "")"
    auth_url="$(printf '%s' "$st_json" | jq -r '.AuthURL // ""' 2>/dev/null || echo "")"
    if printf '%s' "$st_json" | jq -e '.Self.ExitNodeOption == true' >/dev/null 2>&1; then
      exit_node="true"
    fi
    routes="$(printf '%s' "$st_json" | jq -r '(.Self.AllowedIPs // []) | map(select(. != "0.0.0.0/0" and . != "::/0")) | join(",")' 2>/dev/null || echo "")"
  fi

  local suggested_lan=""
  suggested_lan="$(infer_lan_cidr)"

  jq -n \
    --argjson installed "$installed" \
    --argjson running "$running" \
    --arg backend_state "$backend_state" \
    --arg tailscale_ip "$ts_ip" \
    --arg hostname "$hostname" \
    --arg auth_url "$auth_url" \
    --argjson exit_node "$exit_node" \
    --arg routes "$routes" \
    --arg suggested_lan "$suggested_lan" \
    '{
      installed: $installed,
      running: $running,
      backend_state: $backend_state,
      tailscale_ip: $tailscale_ip,
      hostname: $hostname,
      auth_url: $auth_url,
      exit_node: $exit_node,
      routes: $routes,
      suggested_lan: $suggested_lan
    }'
}

cmd_install() {
  require_root
  if command -v tailscale >/dev/null 2>&1; then
    log_info "Tailscale 已安装，跳过安装步骤。"
    systemctl enable --now tailscaled >/dev/null 2>&1 || true
    return 0
  fi

  log_info "正在安装 Tailscale..."
  local -a curl_args=(-fsSL --connect-timeout 10 --max-time 60)
  if [[ -n "${MIXED_PORT:-}" ]]; then
    if curl "${curl_args[@]}" -x "http://127.0.0.1:${MIXED_PORT}" https://tailscale.com/install.sh -o /tmp/ts-install.sh 2>/dev/null; then
      sh /tmp/ts-install.sh
      rm -f /tmp/ts-install.sh
      systemctl enable --now tailscaled >/dev/null 2>&1 || true
      log_info "Tailscale 安装完成。"
      return 0
    fi
  fi
  curl "${curl_args[@]}" https://tailscale.com/install.sh | sh
  systemctl enable --now tailscaled >/dev/null 2>&1 || true
  log_info "Tailscale 安装完成。"
}

cmd_up() {
  require_root
  if ! command -v tailscale >/dev/null 2>&1; then
    log_error "未安装 Tailscale，请先执行 install。"
    exit 1
  fi

  sysctl -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || true
  systemctl enable --now tailscaled >/dev/null 2>&1 || true

  local lan
  lan="$(infer_lan_cidr)"
  local -a args=(up --accept-dns=false)
  if [[ "$EXIT_NODE" -eq 1 ]]; then
    args+=(--advertise-exit-node)
  fi
  if [[ -n "$lan" ]]; then
    args+=("--advertise-routes=${lan}")
  fi
  if [[ -n "$AUTH_KEY" ]]; then
    args+=("--auth-key=${AUTH_KEY}")
  fi

  log_info "正在启动 Tailscale 远程回家网关 (lan=${lan:-none}, exit_node=${EXIT_NODE})..."
  tailscale "${args[@]}"
  log_info "Tailscale 启动完成！请记得在 Tailscale Admin Console 批准该节点的 Exit Node 与子网路由。"
}

cmd_down() {
  require_root
  if ! command -v tailscale >/dev/null 2>&1; then
    log_warn "未安装 Tailscale。"
    return 0
  fi
  tailscale down
  log_info "Tailscale 已关闭。"
}

main() {
  if [[ -f "${SLIPSTREAM_ROOT}/.env" ]]; then
    load_env
  fi
  case "$ACTION" in
    status) cmd_status ;;
    install) cmd_install ;;
    up) cmd_up ;;
    down) cmd_down ;;
    -h|--help) usage ;;
    *)
      log_error "未知操作: ${ACTION}"
      usage
      exit 1
      ;;
  esac
}

main "$@"
