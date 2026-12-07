#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"

RUN_PROBE=1

usage() {
  cat <<'EOF'
用法: status.sh [选项]
  --no-probe    跳过即时 DNS 与代理出站网络探测，仅展示本地状态
  -h, --help    显示帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-probe)
      RUN_PROBE=0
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

print_section() {
  printf '\n=== %s ===\n' "$1"
}

clash_api_get() {
  local path="$1"
  curl -fsS --connect-timeout 2 --max-time 5 \
    -H "Authorization: Bearer ${API_SECRET}" \
    "http://127.0.0.1:${API_PORT}${path}" 2>/dev/null || true
}

show_containers() {
  print_section "容器状态"
  if ! command -v docker >/dev/null 2>&1; then
    echo "docker 未安装或不可用"
    return 0
  fi

  local name status health
  for name in slipstream-core slipstream-ui; do
    status="$(docker inspect -f '{{.State.Status}}' "$name" 2>/dev/null || echo "not-found")"
    health="$(docker inspect -f '{{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}' "$name" 2>/dev/null || echo "n/a")"
    printf '  %-18s status=%-10s health=%s\n' "$name" "$status" "$health"
  done
}

show_core_api() {
  print_section "内核与策略组"
  local ver_json ver
  ver_json="$(clash_api_get "/version")"
  if [[ -z "$ver_json" ]]; then
    echo "  无法连接 mihomo API (127.0.0.1:${API_PORT})"
    return 0
  fi

  ver="$(printf '%s' "$ver_json" | jq -r '.version // "unknown"' 2>/dev/null || echo "unknown")"
  printf '  mihomo 版本 : %s\n' "$ver"

  local group grp_json now
  for group in Proxy Auto-Primary Auto-Backup AI; do
    grp_json="$(clash_api_get "/proxies/${group}")"
    if [[ -n "$grp_json" ]]; then
      now="$(printf '%s' "$grp_json" | jq -r '.now // empty' 2>/dev/null || true)"
      if [[ -n "$now" ]]; then
        printf '  %-12s -> %s\n' "$group" "$now"
      fi
    fi
  done
}

show_probes() {
  if [[ "$RUN_PROBE" -eq 0 ]]; then
    return 0
  fi

  print_section "即时连通性探测"
  local dns_domain="${HEALTH_DNS_TEST_DOMAIN:-qq.com}"
  if command -v dig >/dev/null 2>&1; then
    local dns_res
    dns_res="$(dig +short +time=2 +tries=1 @127.0.0.1 "$dns_domain" A 2>/dev/null | head -n1 || true)"
    if [[ -n "$dns_res" ]] && is_valid_ipv4 "$dns_res" && [[ "$dns_res" != 198.18.* ]]; then
      printf '  本地 DNS (53)    : OK (%s -> %s)\n' "$dns_domain" "$dns_res"
    else
      printf '  本地 DNS (53)    : FAIL (%s -> %s)\n' "$dns_domain" "${dns_res:-timeout/empty}"
    fi
  else
    echo "  本地 DNS (53)    : SKIP (未安装 dig)"
  fi

  local http_code
  http_code="$(curl -sS --connect-timeout 3 --max-time 5 \
    -x "http://127.0.0.1:${MIXED_PORT}" \
    -o /dev/null -w "%{http_code}" \
    "http://cp.cloudflare.com/generate_204" 2>/dev/null || echo "000")"
  if [[ "$http_code" == "204" ]]; then
    echo "  海外代理出站     : OK (HTTP 204)"
  else
    printf '  海外代理出站     : FAIL (HTTP %s)\n' "$http_code"
  fi
}

show_health_state() {
  print_section "健康检查状态"
  local state_file="${SLIPSTREAM_STATE_FILE:-/run/slipstream/health_state}"
  if [[ ! -f "$state_file" && -f /tmp/slipstream_health_state ]]; then
    state_file="/tmp/slipstream_health_state"
  fi

  if [[ -f "$state_file" ]]; then
    sed 's/^/  /' "$state_file"
  else
    echo "  暂无状态文件（healthcheck.sh 尚未运行或系统刚重启）"
  fi
}

show_timers() {
  print_section "systemd 服务与定时任务"
  if ! command -v systemctl >/dev/null 2>&1; then
    echo "  当前环境未检测到 systemctl"
    return 0
  fi

  local t active
  for t in slipstream-admin.service slipstream-health.timer slipstream-update.timer slipstream-check-update.timer; do
    active="$(systemctl is-active "$t" 2>/dev/null || echo "inactive")"
    printf '  %-34s %s\n' "$t" "$active"
  done
}

show_update_status() {
  print_section "版本与更新检查"
  local cur_ver="0.0.0"
  [[ -f "${SLIPSTREAM_ROOT}/VERSION" ]] && cur_ver="$(tr -d '[:space:]' < "${SLIPSTREAM_ROOT}/VERSION")"
  printf '  当前版本         : v%s\n' "$cur_ver"

  local ufile="${SLIPSTREAM_UPDATE_STATE_FILE:-/run/slipstream/update_status.json}"
  if [[ ! -f "$ufile" && -f /tmp/slipstream_update_status.json ]]; then
    ufile="/tmp/slipstream_update_status.json"
  fi
  if [[ -f "$ufile" ]]; then
    local checked s_lat s_has m_lat m_has
    checked="$(jq -r '.checked_at // "-"' "$ufile" 2>/dev/null || echo "-")"
    s_lat="$(jq -r '.slipstream_latest // "-"' "$ufile" 2>/dev/null || echo "-")"
    s_has="$(jq -r '.slipstream_has_update // false' "$ufile" 2>/dev/null || echo "false")"
    m_lat="$(jq -r '.mihomo_latest // "-"' "$ufile" 2>/dev/null || echo "-")"
    m_has="$(jq -r '.mihomo_has_update // false' "$ufile" 2>/dev/null || echo "false")"
    printf '  最近检查         : %s\n' "$checked"
    printf '  Slipstream 最新  : %s (有更新=%s)\n' "$s_lat" "$s_has"
    printf '  mihomo 最新      : %s (有更新=%s)\n' "$m_lat" "$m_has"
  else
    echo "  尚未执行更新检查（可运行 ./scripts/check-update.sh）"
  fi
}

show_backups() {
  print_section "配置备份"
  local backup_dir="${SLIPSTREAM_ROOT}/runtime/backups"
  if [[ ! -d "$backup_dir" ]]; then
    echo "  暂无备份目录"
    return 0
  fi

  local -a files=()
  local b
  while IFS= read -r b; do
    [[ -n "$b" ]] && files+=("$b")
  done < <(ls -1t "${backup_dir}"/config.*.yaml 2>/dev/null || true)

  if [[ "${#files[@]}" -eq 0 ]]; then
    echo "  暂无历史备份"
    return 0
  fi

  printf '  共 %d 份备份（按最新排序）：\n' "${#files[@]}"
  local i
  for ((i = 0; i < ${#files[@]}; i++)); do
    printf '  [%d] %s\n' "$((i + 1))" "$(basename "${files[$i]}")"
  done
}

main() {
  load_env
  echo "Slipstream 运行状态总览 (${SLIPSTREAM_ROOT})"
  show_containers
  show_core_api
  show_probes
  show_health_state
  show_update_status
  show_timers
  show_backups
}

main "$@"
