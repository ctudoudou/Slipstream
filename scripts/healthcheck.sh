#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"
# shellcheck source=scripts/lib/notify.sh
source "${SCRIPT_DIR}/lib/notify.sh"

DNS_FAIL_COUNT=0
DNS_ALERTED=0
DNS_LAST_RESTART_TS=0
PROXY_FAIL_COUNT=0
PROXY_ALERTED=0
STATE_FILE=""

init_state_file() {
  if [[ -n "${SLIPSTREAM_STATE_FILE:-}" ]]; then
    STATE_FILE="${SLIPSTREAM_STATE_FILE}"
    mkdir -p "$(dirname "$STATE_FILE")"
  elif mkdir -p /run/slipstream 2>/dev/null; then
    STATE_FILE="/run/slipstream/health_state"
  else
    STATE_FILE="/tmp/slipstream_health_state"
  fi
}

load_state() {
  if [[ ! -f "$STATE_FILE" ]]; then
    return 0
  fi
  local key val
  while IFS='=' read -r key val || [[ -n "$key" ]]; do
    [[ "$val" =~ ^[0-9]+$ ]] || continue
    case "$key" in
      DNS_FAIL_COUNT) DNS_FAIL_COUNT="$val" ;;
      DNS_ALERTED) DNS_ALERTED="$val" ;;
      DNS_LAST_RESTART_TS) DNS_LAST_RESTART_TS="$val" ;;
      PROXY_FAIL_COUNT) PROXY_FAIL_COUNT="$val" ;;
      PROXY_ALERTED) PROXY_ALERTED="$val" ;;
    esac
  done < "$STATE_FILE"
}

save_state() {
  local tmp_state="${STATE_FILE}.tmp.$$"
  cat > "$tmp_state" <<EOF
DNS_FAIL_COUNT=${DNS_FAIL_COUNT}
DNS_ALERTED=${DNS_ALERTED}
DNS_LAST_RESTART_TS=${DNS_LAST_RESTART_TS}
PROXY_FAIL_COUNT=${PROXY_FAIL_COUNT}
PROXY_ALERTED=${PROXY_ALERTED}
EOF
  mv -f "$tmp_state" "$STATE_FILE"
}

is_core_running() {
  local running
  running="$(docker inspect -f '{{.State.Running}}' slipstream-core 2>/dev/null || echo "false")"
  [[ "$running" == "true" ]]
}

check_local_dns() {
  local test_domain="${HEALTH_DNS_TEST_DOMAIN:-qq.com}"
  local dig_out
  dig_out="$(dig +short +time=2 +tries=1 @127.0.0.1 "$test_domain" A 2>/dev/null || true)"
  local line
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if is_valid_ipv4 "$line" && [[ "$line" != 198.18.* ]]; then
      return 0
    fi
  done <<< "$dig_out"
  return 1
}

clash_api_get() {
  local path="$1"
  curl -fsS --connect-timeout 2 --max-time 5 \
    -H "Authorization: Bearer ${API_SECRET}" \
    "http://127.0.0.1:${API_PORT}${path}" 2>/dev/null || true
}

clash_api_put_json() {
  local path="$1"
  local body="$2"
  local code
  code="$(curl -sS --connect-timeout 2 --max-time 5 -o /dev/null -w "%{http_code}" \
    -X PUT "http://127.0.0.1:${API_PORT}${path}" \
    -H "Authorization: Bearer ${API_SECRET}" \
    -H "Content-Type: application/json" \
    -d "$body" 2>/dev/null || echo "000")"
  [[ "$code" =~ ^2[0-9]{2}$ ]]
}

attempt_proxy_self_heal() {
  local current_now=""
  local proxy_json
  proxy_json="$(clash_api_get "/proxies/Proxy")"
  if [[ -n "$proxy_json" ]]; then
    current_now="$(printf '%s' "$proxy_json" | jq -r '.now // empty' 2>/dev/null || true)"
  fi

  clash_api_get "/providers/proxies/primary/healthcheck" >/dev/null
  if [[ -n "${SUB_URL_BACKUP}" ]]; then
    clash_api_get "/providers/proxies/backup/healthcheck" >/dev/null
  fi

  local action="触发节点测速"
  if [[ -n "${SUB_URL_BACKUP}" && "$current_now" == "Auto-Primary" ]]; then
    if clash_api_put_json "/proxies/Proxy" '{"name":"Auto-Backup"}'; then
      action="Proxy 策略组已从 Auto-Primary 切换至 Auto-Backup"
    else
      action="尝试切换至 Auto-Backup 失败"
    fi
  elif [[ -n "${SUB_URL_BACKUP}" && "$current_now" == "Auto-Backup" ]]; then
    if clash_api_put_json "/proxies/Proxy" '{"name":"Auto-Primary"}'; then
      action="Proxy 策略组已从 Auto-Backup 切回 Auto-Primary"
    else
      action="尝试切回 Auto-Primary 失败"
    fi
  elif [[ -n "$current_now" && "$current_now" != "Auto-Primary" ]]; then
    if clash_api_put_json "/proxies/Proxy" '{"name":"Auto-Primary"}'; then
      action="Proxy 策略组已从 ${current_now} 切回 Auto-Primary"
    else
      action="尝试切回 Auto-Primary 失败"
    fi
  else
    clash_api_get "/group/Auto-Primary/delay?url=http%3A%2F%2Fcp.cloudflare.com%2Fgenerate_204&timeout=5000" >/dev/null
    action="已刷新 primary provider 健康检查并触发 Auto-Primary 重新测速选路"
  fi

  printf '%s (原策略: %s)' "$action" "${current_now:-unknown}"
}

main() {
  require_root
  load_env
  validate_env core
  acquire_lock "${SLIPSTREAM_LOCK_DIR:-/var/lock}/slipstream-health.lock"

  init_state_file
  load_state

  # 检查项 A: 本地 53 端口国内 DNS 防雪崩检查（拨测 fake-ip-filter 内域名）
  if check_local_dns; then
    if [[ "$DNS_ALERTED" -eq 1 ]]; then
      send_notify "info" "Slipstream DNS 服务已恢复" "本地 53 端口与国内 DoH 上游解析恢复正常。"
    fi
    DNS_FAIL_COUNT=0
    DNS_ALERTED=0
    DNS_LAST_RESTART_TS=0
  else
    DNS_FAIL_COUNT=$((DNS_FAIL_COUNT + 1))
    log_warn "本地 DNS 拨测失败 (连续第 ${DNS_FAIL_COUNT} 次)。"

    local core_action="容器运行中，等待下次复检"
    local now_ts cooldown elapsed_since_restart
    now_ts="$(date +%s)"
    cooldown="${HEALTH_RESTART_COOLDOWN:-600}"
    if [[ ! "$cooldown" =~ ^[0-9]+$ ]]; then
      cooldown=600
    fi
    elapsed_since_restart=$((now_ts - DNS_LAST_RESTART_TS))

    if ! is_core_running || [[ "$DNS_FAIL_COUNT" -ge 2 ]]; then
      if [[ "$DNS_LAST_RESTART_TS" -eq 0 || "$elapsed_since_restart" -ge "$cooldown" ]]; then
        log_warn "检测到 slipstream-core 异常或连续 DNS 失败，正在尝试重启容器..."
        DNS_LAST_RESTART_TS="$now_ts"
        if docker_compose restart slipstream-core >/dev/null 2>&1; then
          core_action="已执行 docker compose restart slipstream-core"
        else
          core_action="尝试重启 slipstream-core 失败"
        fi
      else
        local remain=$((cooldown - elapsed_since_restart))
        log_warn "距离上次重启仅过去 ${elapsed_since_restart}s，处于冷却期内（剩余 ${remain}s），跳过重复重启。"
        core_action="重启冷却中（剩余 ${remain}s）"
      fi
    fi

    if [[ "$DNS_ALERTED" -eq 0 ]]; then
      send_notify "critical" "Slipstream 本地 DNS 异常" "127.0.0.1:53 解析国内域名失败（连续 ${DNS_FAIL_COUNT} 次），${core_action}。"
      DNS_ALERTED=1
    fi
    save_state
    exit 1
  fi

  # 检查项 B: 海外代理出站连通性检查
  if [[ -z "${SUB_URL_PRIMARY}" ]]; then
    log_info "尚未配置 SUB_URL_PRIMARY（待配置直连模式），跳过海外代理出站拨测。"
    PROXY_FAIL_COUNT=0
    PROXY_ALERTED=0
    save_state
    return 0
  fi

  local http_code
  http_code="$(curl -sS --connect-timeout 3 --max-time 5 \
    -x "http://127.0.0.1:${MIXED_PORT}" \
    -o /dev/null -w "%{http_code}" \
    "http://cp.cloudflare.com/generate_204" 2>/dev/null || echo "000")"

  if [[ "$http_code" == "204" ]]; then
    if [[ "$PROXY_ALERTED" -eq 1 ]]; then
      send_notify "info" "Slipstream 代理出站已恢复" "海外代理拨测恢复返回 HTTP 204（此前连续失败 ${PROXY_FAIL_COUNT} 次）。"
    fi
    PROXY_FAIL_COUNT=0
    PROXY_ALERTED=0
    save_state
    return 0
  fi

  PROXY_FAIL_COUNT=$((PROXY_FAIL_COUNT + 1))
  log_warn "海外代理出站拨测失败 (HTTP ${http_code}，连续第 ${PROXY_FAIL_COUNT}/${HEALTH_FAIL_THRESHOLD} 次)。"

  if [[ "$PROXY_FAIL_COUNT" -ge "${HEALTH_FAIL_THRESHOLD}" ]]; then
    local heal_summary
    heal_summary="$(attempt_proxy_self_heal)"
    log_warn "达到故障阈值，自愈动作: ${heal_summary}"
    if [[ "$PROXY_ALERTED" -eq 0 ]]; then
      send_notify "warning" "Slipstream 代理出站故障" "代理拨测连续失败 ${PROXY_FAIL_COUNT} 次（最近状态码 HTTP ${http_code}）。自愈操作: ${heal_summary}。"
      PROXY_ALERTED=1
    fi
  fi

  save_state
  exit 1
}

main "$@"
