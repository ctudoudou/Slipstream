#!/usr/bin/env bash
# Slipstream 公共基础库

if [[ -z "${SLIPSTREAM_ROOT:-}" ]]; then
  SLIPSTREAM_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
fi
export SLIPSTREAM_ROOT

_slipstream_log() {
  local level="$1"
  shift
  local msg="$*"
  local ts
  ts="$(date '+%Y-%m-%d %H:%M:%S')"
  printf '[%s] [%s] %s\n' "$ts" "$level" "$msg" >&2
  if command -v logger >/dev/null 2>&1; then
    logger -t slipstream "[$level] $msg" >/dev/null 2>&1 || true
  fi
}

log_info() {
  _slipstream_log "INFO" "$*"
}

log_warn() {
  _slipstream_log "WARN" "$*"
}

log_error() {
  _slipstream_log "ERROR" "$*"
}

require_root() {
  if [[ "${SLIPSTREAM_SKIP_ROOT_CHECK:-0}" == "1" ]]; then
    return 0
  fi
  if [[ "$(id -u)" -ne 0 ]]; then
    log_error "此脚本需要 root 权限运行，请使用 sudo 或切换至 root 用户。"
    return 1
  fi
}

load_env() {
  local env_file="${SLIPSTREAM_ROOT}/.env"
  if [[ ! -f "$env_file" ]]; then
    log_error "未找到配置文件: ${env_file}（请先执行: cp .env.example .env && chmod 600 .env）"
    return 1
  fi

  local perms=""
  if stat -c '%a' "$env_file" >/dev/null 2>&1; then
    perms="$(stat -c '%a' "$env_file")"
  elif stat -f '%Lp' "$env_file" >/dev/null 2>&1; then
    perms="$(stat -f '%Lp' "$env_file")"
  fi
  if [[ -n "$perms" && "$perms" != "600" ]]; then
    log_warn "${env_file} 当前权限为 ${perms}，建议执行 chmod 600 ${env_file} 保护敏感凭证。"
  fi

  set -a
  # shellcheck source=/dev/null
  source "$env_file"
  set +a

  : "${ADMIN_PORT:=8081}"
  : "${IPV6_ENABLE:=false}"
  : "${SUB_FETCH_MODE:=auto}"
  : "${SUB_FETCH_PROXY:=}"
  : "${RULESET_BASE:=https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo}"
  : "${HEALTH_FAIL_THRESHOLD:=3}"
  : "${HEALTH_RESTART_COOLDOWN:=600}"
  : "${UPDATE_CHECK_REPO:=ctudoudou/Slipstream}"
  : "${GITHUB_TOKEN:=}"
  : "${AUTO_UPDATE_ENABLE:=false}"
  : "${NOTIFY_TYPE:=none}"
  : "${SUB_URL_PRIMARY:=}"
  : "${SUB_URL_BACKUP:=}"
  : "${TG_BOT_TOKEN:=}"
  : "${TG_CHAT_ID:=}"
  : "${BARK_URL:=}"
  : "${WEBHOOK_URL:=}"
  : "${VM_STATIC_IP:=}"
  : "${VM_GATEWAY:=}"
  : "${VM_HOST_DNS:=}"
  : "${DOCKER_APT_MIRROR:=https://mirrors.aliyun.com/docker-ce}"

  RULESET_BASE="${RULESET_BASE%/}"
  DOCKER_APT_MIRROR="${DOCKER_APT_MIRROR%/}"

  export ADMIN_PORT IPV6_ENABLE SUB_FETCH_MODE SUB_FETCH_PROXY RULESET_BASE
  export HEALTH_FAIL_THRESHOLD HEALTH_RESTART_COOLDOWN UPDATE_CHECK_REPO GITHUB_TOKEN AUTO_UPDATE_ENABLE NOTIFY_TYPE SUB_URL_PRIMARY SUB_URL_BACKUP
  export TG_BOT_TOKEN TG_CHAT_ID BARK_URL WEBHOOK_URL
  export VM_STATIC_IP VM_GATEWAY VM_HOST_DNS DOCKER_APT_MIRROR
}

is_valid_ipv4() {
  local ip="$1"
  local IFS='.'
  local -a octets=()
  read -r -a octets <<< "$ip"
  if [[ "${#octets[@]}" -ne 4 ]]; then
    return 1
  fi
  local o
  for o in "${octets[@]}"; do
    if [[ ! "$o" =~ ^[0-9]+$ ]]; then
      return 1
    fi
    if [[ "${#o}" -gt 1 && "$o" == 0* ]]; then
      return 1
    fi
    if [[ "$o" -lt 0 || "$o" -gt 255 ]]; then
      return 1
    fi
  done
  return 0
}

is_valid_ipv4_cidr() {
  local cidr="$1"
  if [[ "$cidr" != */* ]]; then
    return 1
  fi
  local ip="${cidr%/*}"
  local prefix="${cidr#*/}"
  if ! is_valid_ipv4 "$ip"; then
    return 1
  fi
  if [[ ! "$prefix" =~ ^[0-9]+$ ]] || [[ "$prefix" -lt 1 || "$prefix" -gt 32 ]]; then
    return 1
  fi
  return 0
}

is_valid_port() {
  local port="$1"
  if [[ ! "$port" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  if [[ "$port" -lt 1 || "$port" -gt 65535 ]]; then
    return 1
  fi
  return 0
}

_is_http_url() {
  local url="$1"
  [[ "$url" =~ ^https?://.+ ]]
}

validate_env() {
  local scope="${1:-core}"
  local errors=0

  if [[ -z "${MIHOMO_IMAGE:-}" ]]; then
    log_error "环境变量 MIHOMO_IMAGE 不能为空。"
    errors=$((errors + 1))
  fi
  if [[ -z "${METACUBEXD_IMAGE:-}" ]]; then
    log_error "环境变量 METACUBEXD_IMAGE 不能为空。"
    errors=$((errors + 1))
  fi

  if [[ -z "${API_SECRET:-}" || "${API_SECRET}" == change_me* ]]; then
    log_error "环境变量 API_SECRET 未设置或仍为默认值，请改为强随机字符串。"
    errors=$((errors + 1))
  elif [[ "${API_SECRET}" == *\"* || "${API_SECRET}" == *\\* || "${API_SECRET}" =~ [[:space:]] ]]; then
    log_error "环境变量 API_SECRET 不能包含双引号、反斜杠或空白字符。"
    errors=$((errors + 1))
  fi

  if ! is_valid_port "${MIXED_PORT:-}"; then
    log_error "环境变量 MIXED_PORT 无效: ${MIXED_PORT:-<empty>}"
    errors=$((errors + 1))
  fi
  if ! is_valid_port "${API_PORT:-}"; then
    log_error "环境变量 API_PORT 无效: ${API_PORT:-<empty>}"
    errors=$((errors + 1))
  fi
  if ! is_valid_port "${WEBUI_PORT:-}"; then
    log_error "环境变量 WEBUI_PORT 无效: ${WEBUI_PORT:-<empty>}"
    errors=$((errors + 1))
  fi
  if ! is_valid_port "${ADMIN_PORT:-}"; then
    log_error "环境变量 ADMIN_PORT 无效: ${ADMIN_PORT:-<empty>}"
    errors=$((errors + 1))
  fi

  if [[ -n "${SUB_URL_PRIMARY:-}" ]] && ! _is_http_url "${SUB_URL_PRIMARY}"; then
    log_error "环境变量 SUB_URL_PRIMARY 若配置则必须为有效的 http(s):// URL。"
    errors=$((errors + 1))
  fi
  if [[ -n "${SUB_URL_BACKUP:-}" ]] && ! _is_http_url "${SUB_URL_BACKUP}"; then
    log_error "环境变量 SUB_URL_BACKUP 若配置则必须为有效的 http(s):// URL。"
    errors=$((errors + 1))
  fi
  if [[ -z "${SUB_URL_PRIMARY:-}" && -n "${SUB_URL_BACKUP:-}" ]]; then
    log_error "配置了 SUB_URL_BACKUP 时必须同时配置 SUB_URL_PRIMARY。"
    errors=$((errors + 1))
  fi

  case "${IPV6_ENABLE}" in
    true|false) ;;
    *)
      log_error "环境变量 IPV6_ENABLE 必须为 true 或 false（当前: ${IPV6_ENABLE}）。"
      errors=$((errors + 1))
      ;;
  esac

  case "${SUB_FETCH_MODE}" in
    direct|proxy|auto) ;;
    *)
      log_error "环境变量 SUB_FETCH_MODE 必须为 direct | proxy | auto（当前: ${SUB_FETCH_MODE}）。"
      errors=$((errors + 1))
      ;;
  esac

  if [[ "${SUB_FETCH_MODE}" == "proxy" && -z "${SUB_FETCH_PROXY}" ]]; then
    log_error "SUB_FETCH_MODE=proxy 时必须设置 SUB_FETCH_PROXY。"
    errors=$((errors + 1))
  fi

  if ! _is_http_url "${RULESET_BASE}"; then
    log_error "环境变量 RULESET_BASE 必须为有效的 http(s):// URL。"
    errors=$((errors + 1))
  fi

  if [[ ! "${HEALTH_FAIL_THRESHOLD}" =~ ^[0-9]+$ || "${HEALTH_FAIL_THRESHOLD}" -lt 1 ]]; then
    log_error "环境变量 HEALTH_FAIL_THRESHOLD 必须为正整数（当前: ${HEALTH_FAIL_THRESHOLD}）。"
    errors=$((errors + 1))
  fi
  if [[ ! "${HEALTH_RESTART_COOLDOWN}" =~ ^[0-9]+$ ]]; then
    log_error "环境变量 HEALTH_RESTART_COOLDOWN 必须为非负整数（当前: ${HEALTH_RESTART_COOLDOWN}）。"
    errors=$((errors + 1))
  fi

  case "${NOTIFY_TYPE}" in
    none|telegram|bark|webhook) ;;
    *)
      log_error "环境变量 NOTIFY_TYPE 必须为 none | telegram | bark | webhook（当前: ${NOTIFY_TYPE}）。"
      errors=$((errors + 1))
      ;;
  esac

  if [[ "$scope" == "vm" ]]; then
    if ! is_valid_ipv4_cidr "${VM_STATIC_IP}"; then
      log_error "环境变量 VM_STATIC_IP 必须为有效 IPv4 CIDR（例如 192.168.1.2/24）。"
      errors=$((errors + 1))
    fi
    if ! is_valid_ipv4 "${VM_GATEWAY}"; then
      log_error "环境变量 VM_GATEWAY 必须为有效 IPv4 地址。"
      errors=$((errors + 1))
    fi
    if ! is_valid_ipv4 "${VM_HOST_DNS}"; then
      log_error "环境变量 VM_HOST_DNS 必须为有效 IPv4 地址。"
      errors=$((errors + 1))
    elif [[ "${VM_HOST_DNS}" == 127.* || "${VM_HOST_DNS}" == "0.0.0.0" ]]; then
      log_error "严禁将 VM_HOST_DNS 设为 ${VM_HOST_DNS}，代理容器故障时会导致 VM 无法自救。"
      errors=$((errors + 1))
    fi
    if ! _is_http_url "${DOCKER_APT_MIRROR}"; then
      log_error "环境变量 DOCKER_APT_MIRROR 必须为有效的 http(s):// URL。"
      errors=$((errors + 1))
    fi
  fi

  if [[ "$errors" -gt 0 ]]; then
    return 1
  fi
}

acquire_lock() {
  local lock_file="$1"
  local lock_dir
  lock_dir="$(dirname "$lock_file")"
  mkdir -p "$lock_dir"
  exec 9>"$lock_file"
  if ! flock -n 9; then
    log_error "无法获取排他锁 ${lock_file}，可能已有同类任务正在运行。"
    return 1
  fi
}

docker_compose() {
  docker compose \
    --project-directory "$SLIPSTREAM_ROOT" \
    --env-file "${SLIPSTREAM_ROOT}/.env" \
    -f "${SLIPSTREAM_ROOT}/docker-compose.yml" \
    "$@"
}

file_sha256() {
  local target="$1"
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$target" | awk '{print $1}'
  else
    shasum -a 256 "$target" | awk '{print $1}'
  fi
}
