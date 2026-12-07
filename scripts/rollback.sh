#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"
# shellcheck source=scripts/lib/notify.sh
source "${SCRIPT_DIR}/lib/notify.sh"

LIST_ONLY=0
DRY_RUN=0
TARGET_ARG=""

usage() {
  cat <<'EOF'
用法: rollback.sh [选项] [备份序号或文件名]
  -l, --list    列出 runtime/backups/ 中所有可用备份
  --dry-run     仅执行 mihomo -t 预检，不覆盖现网配置也不触发热重载
  -h, --help    显示帮助信息

示例:
  rollback.sh --list                     查看所有历史备份
  rollback.sh                            回滚至最新一份备份（序号 1）
  rollback.sh 2                          回滚至序号为 2 的备份
  rollback.sh config.20261201-030000.yaml 指定文件名回滚
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -l|--list)
      LIST_ONLY=1
      ;;
    --dry-run)
      DRY_RUN=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      log_error "未知参数: $1"
      usage
      exit 1
      ;;
    *)
      if [[ -n "$TARGET_ARG" ]]; then
        log_error "仅支持指定一个备份目标，多余参数: $1"
        usage
        exit 1
      fi
      TARGET_ARG="$1"
      ;;
  esac
  shift
done

list_backup_files() {
  local backup_dir="${SLIPSTREAM_ROOT}/runtime/backups"
  ls -1t "${backup_dir}"/config.*.yaml 2>/dev/null || true
}

reload_core_config() {
  local http_code
  http_code="$(curl -sS --connect-timeout 3 --max-time 10 -o /dev/null -w "%{http_code}" \
    -X PUT "http://127.0.0.1:${API_PORT}/configs?force=true" \
    -H "Authorization: Bearer ${API_SECRET}" \
    -H "Content-Type: application/json" \
    -d '{"path":"/root/.config/mihomo/config.yaml"}' || echo "000")"
  [[ "$http_code" =~ ^2[0-9]{2}$ ]]
}

_ROLLBACK_STAGING_DIR=""
_cleanup_staging() {
  if [[ -n "${_ROLLBACK_STAGING_DIR:-}" ]]; then
    rm -rf "${_ROLLBACK_STAGING_DIR}"
  fi
}

main() {
  local backup_dir="${SLIPSTREAM_ROOT}/runtime/backups"
  local -a backups=()
  local b
  while IFS= read -r b; do
    [[ -n "$b" ]] && backups+=("$b")
  done < <(list_backup_files)

  if [[ "$LIST_ONLY" -eq 1 ]]; then
    if [[ "${#backups[@]}" -eq 0 ]]; then
      echo "暂无可用备份 (${backup_dir})"
      return 0
    fi
    local i
    for ((i = 0; i < ${#backups[@]}; i++)); do
      printf '[%d] %s\n' "$((i + 1))" "$(basename "${backups[$i]}")"
    done
    return 0
  fi

  require_root
  load_env
  validate_env core
  acquire_lock "${SLIPSTREAM_LOCK_DIR:-/var/lock}/slipstream-update.lock"

  if [[ "${#backups[@]}" -eq 0 ]]; then
    log_error "未在 ${backup_dir} 找到任何历史备份文件。"
    exit 1
  fi

  local target_file=""
  if [[ -z "$TARGET_ARG" ]]; then
    target_file="${backups[0]}"
  elif [[ "$TARGET_ARG" =~ ^[0-9]+$ ]]; then
    local idx=$((TARGET_ARG - 1))
    if [[ "$idx" -lt 0 || "$idx" -ge "${#backups[@]}" ]]; then
      log_error "备份序号超出范围: ${TARGET_ARG}（当前共 ${#backups[@]} 份备份，可执行 --list 查看）"
      exit 1
    fi
    target_file="${backups[$idx]}"
  elif [[ -f "$TARGET_ARG" ]]; then
    target_file="$TARGET_ARG"
  elif [[ -f "${backup_dir}/${TARGET_ARG}" ]]; then
    target_file="${backup_dir}/${TARGET_ARG}"
  else
    log_error "未找到指定的备份文件: ${TARGET_ARG}"
    exit 1
  fi

  log_info "目标回滚备份: ${target_file}"

  local runtime_dir="${SLIPSTREAM_ROOT}/runtime"
  mkdir -p "${runtime_dir}/providers" "${runtime_dir}/ruleset"

  local staging_dir
  staging_dir="$(mktemp -d "${runtime_dir}/.rollback.XXXXXX")"
  _ROLLBACK_STAGING_DIR="$staging_dir"
  trap _cleanup_staging EXIT

  mkdir -p "${staging_dir}/providers" "${staging_dir}/ruleset"
  cp -f "${runtime_dir}/providers/"* "${staging_dir}/providers/" 2>/dev/null || true
  cp -f "${runtime_dir}/ruleset/"* "${staging_dir}/ruleset/" 2>/dev/null || true
  cp -f "$target_file" "${staging_dir}/config.yaml"

  log_info "正在对目标备份执行 mihomo -t 静态预检..."
  local check_log
  if ! check_log="$(docker run --rm --network none \
    -v "${staging_dir}:/root/.config/mihomo" \
    "${MIHOMO_IMAGE}" -t -d /root/.config/mihomo -f /root/.config/mihomo/config.yaml 2>&1)"; then
    log_error "目标备份未通过 mihomo -t 预检，已中止回滚："
    log_error "$check_log"
    exit 1
  fi
  log_info "目标备份预检通过。"

  if [[ "$DRY_RUN" -eq 1 ]]; then
    log_info "--dry-run 模式：预检通过，未修改现网配置。"
    return 0
  fi

  local live_config="${runtime_dir}/config.yaml"
  if [[ -f "$live_config" ]]; then
    local pre_bak="${backup_dir}/config.pre-rollback.$(date '+%Y%m%d-%H%M%S').yaml"
    cp -f "$live_config" "$pre_bak"
    chmod 600 "$pre_bak"
    log_info "已保存当前配置快照至 ${pre_bak}"
  fi

  chmod 600 "${staging_dir}/config.yaml"
  mv -f "${staging_dir}/config.yaml" "$live_config"
  log_info "已原子恢复 ${live_config}"

  if reload_core_config; then
    log_info "mihomo API 热重载成功，回滚完成。"
    send_notify "warning" "Slipstream 已手动回滚配置" "已回滚至 $(basename "$target_file") 并完成热重载。"
  else
    log_error "配置已写入磁盘，但 mihomo API 热重载失败！请检查容器状态或执行 docker compose restart slipstream-core。"
    send_notify "critical" "Slipstream 手动回滚后重载失败" "已恢复 $(basename "$target_file")，但 API 热重载失败，请立即排查。"
    exit 1
  fi
}

main "$@"
