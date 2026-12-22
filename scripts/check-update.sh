#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"
# shellcheck source=scripts/lib/notify.sh
source "${SCRIPT_DIR}/lib/notify.sh"

QUIET=0
NO_NOTIFY=0

usage() {
  cat <<'EOF'
用法: check-update.sh [选项]
  检查 Slipstream 与 mihomo 内核是否有新版本发布，并写入状态文件与按需告警。

选项:
  --no-notify   仅检查并写入状态文件，不发送告警通知
  -q, --quiet   精简输出
  -h, --help    显示帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-notify)
      NO_NOTIFY=1
      ;;
    -q|--quiet)
      QUIET=1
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

resolve_state_file() {
  if [[ -n "${SLIPSTREAM_UPDATE_STATE_FILE:-}" ]]; then
    mkdir -p "$(dirname "${SLIPSTREAM_UPDATE_STATE_FILE}")"
    printf '%s' "${SLIPSTREAM_UPDATE_STATE_FILE}"
  elif mkdir -p /run/slipstream 2>/dev/null; then
    printf '%s' "/run/slipstream/update_status.json"
  else
    printf '%s' "/tmp/slipstream_update_status.json"
  fi
}

fetch_github_latest_via_redirect() {
  local repo="$1"
  local url="https://github.com/${repo}/releases/latest"
  local -a base_args=(-fsSL -I --connect-timeout 5 --max-time 12 -A "Slipstream-Updater" -o /dev/null -w '%{url_effective}')
  local final_url=""

  if [[ -n "${MIXED_PORT:-}" ]]; then
    final_url="$(curl "${base_args[@]}" -x "http://127.0.0.1:${MIXED_PORT}" "$url" 2>/dev/null || true)"
  fi
  if [[ -z "$final_url" && -n "${SUB_FETCH_PROXY:-}" ]]; then
    final_url="$(curl "${base_args[@]}" -x "${SUB_FETCH_PROXY}" "$url" 2>/dev/null || true)"
  fi
  if [[ -z "$final_url" ]]; then
    final_url="$(curl "${base_args[@]}" "$url" 2>/dev/null || true)"
  fi

  if [[ "$final_url" == *"/releases/tag/"* ]]; then
    local tag="${final_url##*/releases/tag/}"
    tag="${tag%%[?#]*}"
    if [[ -n "$tag" ]]; then
      jq -n --arg tag "$tag" --arg url "$final_url" '{tag_name: $tag, html_url: $url}'
      return 0
    fi
  fi
  return 0
}

fetch_github_latest_json() {
  local repo="$1"
  local url="https://api.github.com/repos/${repo}/releases/latest"
  local -a base_args=(-fsSL --connect-timeout 5 --max-time 12 -H "Accept: application/vnd.github+json" -A "Slipstream-Updater")
  if [[ -n "${GITHUB_TOKEN:-}" ]]; then
    base_args+=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
  fi
  local out=""

  # 优先尝试本机已运行的代理（国内环境最稳），再尝试外部代理，最后尝试直连
  if [[ -n "${MIXED_PORT:-}" ]]; then
    out="$(curl "${base_args[@]}" -x "http://127.0.0.1:${MIXED_PORT}" "$url" 2>/dev/null || true)"
  fi
  if [[ -z "$out" && -n "${SUB_FETCH_PROXY:-}" ]]; then
    out="$(curl "${base_args[@]}" -x "${SUB_FETCH_PROXY}" "$url" 2>/dev/null || true)"
  fi
  if [[ -z "$out" ]]; then
    out="$(curl "${base_args[@]}" "$url" 2>/dev/null || true)"
  fi

  # 若共享代理 IP 触发 GitHub API 限流（403）导致返回空或无 tag_name，自动回退到免限流的 releases/latest 重定向
  local parsed_tag=""
  if [[ -n "$out" ]]; then
    parsed_tag="$(printf '%s' "$out" | jq -r '.tag_name // empty' 2>/dev/null || true)"
  fi
  if [[ -z "$parsed_tag" ]]; then
    out="$(fetch_github_latest_via_redirect "$repo")"
  fi
  printf '%s' "$out"
}

normalize_ver() {
  local v="$1"
  v="${v#v}"
  v="${v#V}"
  printf '%s' "$v"
}

extract_image_tag() {
  local img="$1"
  if [[ "$img" == *:* ]]; then
    printf '%s' "${img##*:}"
  else
    printf 'latest'
  fi
}

is_newer_version() {
  local current_raw="$1"
  local latest_raw="$2"
  local cur lat
  cur="$(normalize_ver "$current_raw")"
  lat="$(normalize_ver "$latest_raw")"
  if [[ -z "$lat" || -z "$cur" || "$cur" == "latest" ]]; then
    return 1
  fi
  if [[ "$cur" == "$lat" ]]; then
    return 1
  fi
  # 使用 sort -V 比较语义化版本号
  local highest
  highest="$(printf '%s\n%s\n' "$cur" "$lat" | sort -V | tail -n1)"
  [[ "$highest" == "$lat" ]]
}

main() {
  load_env

  local state_file
  state_file="$(resolve_state_file)"

  local slip_cur="0.0.0"
  if [[ -f "${SLIPSTREAM_ROOT}/VERSION" ]]; then
    slip_cur="$(tr -d '[:space:]' < "${SLIPSTREAM_ROOT}/VERSION")"
  fi
  local mihomo_cur
  mihomo_cur="$(extract_image_tag "${MIHOMO_IMAGE:-}")"

  local prev_notified_slip="" prev_notified_mihomo=""
  if [[ -f "$state_file" ]]; then
    prev_notified_slip="$(jq -r '.notified_slipstream // empty' "$state_file" 2>/dev/null || true)"
    prev_notified_mihomo="$(jq -r '.notified_mihomo // empty' "$state_file" 2>/dev/null || true)"
  fi

  local slip_latest="" slip_url="" slip_has_update="false"
  if [[ -n "${UPDATE_CHECK_REPO:-}" ]]; then
    local slip_json
    slip_json="$(fetch_github_latest_json "${UPDATE_CHECK_REPO}")"
    if [[ -n "$slip_json" ]]; then
      slip_latest="$(printf '%s' "$slip_json" | jq -r '.tag_name // empty' 2>/dev/null || true)"
      slip_url="$(printf '%s' "$slip_json" | jq -r '.html_url // empty' 2>/dev/null || true)"
      if is_newer_version "$slip_cur" "$slip_latest"; then
        slip_has_update="true"
      fi
    fi
  fi

  local mihomo_latest="" mihomo_url="" mihomo_has_update="false"
  local mihomo_json
  mihomo_json="$(fetch_github_latest_json "MetaCubeX/mihomo")"
  if [[ -n "$mihomo_json" ]]; then
    mihomo_latest="$(printf '%s' "$mihomo_json" | jq -r '.tag_name // empty' 2>/dev/null || true)"
    mihomo_url="$(printf '%s' "$mihomo_json" | jq -r '.html_url // empty' 2>/dev/null || true)"
    if is_newer_version "$mihomo_cur" "$mihomo_latest"; then
      mihomo_has_update="true"
    fi
  fi

  local notified_slip="$prev_notified_slip"
  local notified_mihomo="$prev_notified_mihomo"
  local notify_lines=""

  if [[ "$slip_has_update" == "true" && "$slip_latest" != "$prev_notified_slip" ]]; then
    notify_lines="${notify_lines}Slipstream 发现新版本: ${slip_latest} (当前: v${slip_cur}) ${slip_url}"$'\n'
    notified_slip="$slip_latest"
  fi
  if [[ "$mihomo_has_update" == "true" && "$mihomo_latest" != "$prev_notified_mihomo" ]]; then
    notify_lines="${notify_lines}mihomo 内核发现新版本: ${mihomo_latest} (当前: ${mihomo_cur}) ${mihomo_url}"$'\n'
    notified_mihomo="$mihomo_latest"
  fi

  local checked_at
  checked_at="$(date '+%Y-%m-%d %H:%M:%S')"

  local tmp_state="${state_file}.tmp.$$"
  jq -n \
    --arg checked_at "$checked_at" \
    --arg slipstream_current "$slip_cur" \
    --arg slipstream_latest "$slip_latest" \
    --arg slipstream_url "$slip_url" \
    --argjson slipstream_has_update "$slip_has_update" \
    --arg mihomo_current "$mihomo_cur" \
    --arg mihomo_latest "$mihomo_latest" \
    --arg mihomo_url "$mihomo_url" \
    --argjson mihomo_has_update "$mihomo_has_update" \
    --arg notified_slipstream "$notified_slip" \
    --arg notified_mihomo "$notified_mihomo" \
    '{
      checked_at: $checked_at,
      slipstream_current: $slipstream_current,
      slipstream_latest: $slipstream_latest,
      slipstream_url: $slipstream_url,
      slipstream_has_update: $slipstream_has_update,
      mihomo_current: $mihomo_current,
      mihomo_latest: $mihomo_latest,
      mihomo_url: $mihomo_url,
      mihomo_has_update: $mihomo_has_update,
      notified_slipstream: $notified_slipstream,
      notified_mihomo: $notified_mihomo
    }' > "$tmp_state"
  mv -f "$tmp_state" "$state_file"

  if [[ "$NO_NOTIFY" -eq 0 && -n "$notify_lines" ]]; then
    send_notify "info" "发现可用版本更新" "$notify_lines"
  fi

  if [[ "$QUIET" -eq 0 ]]; then
    printf '检查时间   : %s\n' "$checked_at"
    printf 'Slipstream : 当前 v%s | 最新 %s | 有更新=%s\n' "$slip_cur" "${slip_latest:-<获取失败/暂无发布>}" "$slip_has_update"
    printf 'mihomo 内核: 当前 %s | 最新 %s | 有更新=%s\n' "$mihomo_cur" "${mihomo_latest:-<获取失败>}" "$mihomo_has_update"
  fi

  if [[ "${AUTO_UPDATE_ENABLE:-false}" == "true" && "$slip_has_update" == "true" && -n "$slip_latest" ]]; then
    log_info "已开启 AUTO_UPDATE_ENABLE=true，检测到新版本 ${slip_latest}，正在自动执行 self-update.sh..."
    if "${SLIPSTREAM_ROOT}/scripts/self-update.sh" --tag "$slip_latest"; then
      log_info "自动静默升级至 ${slip_latest} 完成。"
    else
      log_error "自动升级至 ${slip_latest} 失败，请人工排查。"
      if [[ "$NO_NOTIFY" -eq 0 ]]; then
        send_notify "warning" "Slipstream 自动更新失败" "尝试自动升级至 ${slip_latest} 失败，请查看 journalctl -u slipstream-check-update.service。"
      fi
    fi
  fi
}

main "$@"
