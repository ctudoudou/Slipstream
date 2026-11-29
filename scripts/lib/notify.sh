#!/usr/bin/env bash
# Slipstream 多渠道告警通知模块

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  set -euo pipefail
  _notify_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
  # shellcheck source=scripts/lib/common.sh
  source "${_notify_dir}/common.sh"
  if [[ -f "${SLIPSTREAM_ROOT}/.env" ]]; then
    load_env
  fi
fi

_notify_curl_json() {
  local url="$1"
  local payload="$2"
  local proxy="${3:-}"
  local -a args=(
    -fsS
    --connect-timeout 3
    --max-time 5
    -H "Content-Type: application/json"
    -X POST
    -d "$payload"
  )
  if [[ -n "$proxy" ]]; then
    args+=(-x "$proxy")
  fi
  curl "${args[@]}" "$url" >/dev/null
}

send_notify() {
  local level="${1:-info}"
  local title="${2:-Slipstream 通知}"
  local message="${3:-}"
  local notify_type="${NOTIFY_TYPE:-none}"
  local host_tag
  host_tag="$(hostname 2>/dev/null || echo "slipstream")"
  local full_text="[Slipstream][${level}][${host_tag}] ${title}
${message}"

  case "$notify_type" in
    none|"")
      log_info "[notify:none] [$level] $title - $message"
      return 0
      ;;
    telegram)
      if [[ -z "${TG_BOT_TOKEN:-}" || -z "${TG_CHAT_ID:-}" ]]; then
        log_warn "NOTIFY_TYPE=telegram 但未配置 TG_BOT_TOKEN 或 TG_CHAT_ID，跳过推送。"
        return 0
      fi
      local tg_url="https://api.telegram.org/bot${TG_BOT_TOKEN}/sendMessage"
      local tg_payload
      tg_payload="$(jq -nc \
        --arg chat_id "${TG_CHAT_ID}" \
        --arg text "$full_text" \
        '{chat_id: $chat_id, text: $text, disable_web_page_preview: true}')" || {
        log_warn "构造 Telegram JSON 失败。"
        return 0
      }
      if [[ -n "${MIXED_PORT:-}" ]] && _notify_curl_json "$tg_url" "$tg_payload" "http://127.0.0.1:${MIXED_PORT}" 2>/dev/null; then
        return 0
      fi
      if _notify_curl_json "$tg_url" "$tg_payload" "" 2>/dev/null; then
        return 0
      fi
      log_warn "Telegram 告警推送失败（如代理已断连，国内直连通常无法触达 api.telegram.org，建议改用 Bark/企业微信/飞书）。"
      return 0
      ;;
    bark)
      if [[ -z "${BARK_URL:-}" ]]; then
        log_warn "NOTIFY_TYPE=bark 但未配置 BARK_URL，跳过推送。"
        return 0
      fi
      local bark_endpoint="${BARK_URL%/}"
      local bark_payload
      bark_payload="$(jq -nc \
        --arg title "[${level}] ${title}" \
        --arg body "${message} (${host_tag})" \
        --arg group "Slipstream" \
        '{title: $title, body: $body, group: $group}')" || {
        log_warn "构造 Bark JSON 失败。"
        return 0
      }
      if ! _notify_curl_json "$bark_endpoint" "$bark_payload" "" 2>/dev/null; then
        log_warn "Bark 告警推送失败。"
      fi
      return 0
      ;;
    webhook)
      if [[ -z "${WEBHOOK_URL:-}" ]]; then
        log_warn "NOTIFY_TYPE=webhook 但未配置 WEBHOOK_URL，跳过推送。"
        return 0
      fi
      local wh_payload
      case "${WEBHOOK_URL}" in
        *feishu.cn*|*larksuite.com*)
          wh_payload="$(jq -nc --arg text "$full_text" '{msg_type: "text", content: {text: $text}}')" || return 0
          ;;
        *qyapi.weixin.qq.com*|*oapi.dingtalk.com*)
          wh_payload="$(jq -nc --arg text "$full_text" '{msgtype: "text", text: {content: $text}}')" || return 0
          ;;
        *)
          wh_payload="$(jq -nc \
            --arg level "$level" \
            --arg title "$title" \
            --arg message "$message" \
            --arg host "$host_tag" \
            --arg text "$full_text" \
            '{level: $level, title: $title, message: $message, host: $host, text: $text}')" || return 0
          ;;
      esac
      if ! _notify_curl_json "${WEBHOOK_URL}" "$wh_payload" "" 2>/dev/null; then
        log_warn "Webhook 告警推送失败。"
      fi
      return 0
      ;;
    *)
      log_warn "未知的 NOTIFY_TYPE=${notify_type}，跳过推送。"
      return 0
      ;;
  esac
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  if [[ $# -lt 2 ]]; then
    echo "用法: $0 <level> <title> [message]" >&2
    exit 1
  fi
  send_notify "$1" "$2" "${3:-}"
fi
