#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"
# shellcheck source=scripts/lib/notify.sh
source "${SCRIPT_DIR}/lib/notify.sh"

TARGET_TAG=""
LOCAL_ZIP=""
FROM_WEBUI=0
SKIP_RELOAD=0

usage() {
  cat <<'EOF'
用法: self-update.sh [选项]
  自动从 GitHub Releases 下载最新离线部署包（或使用本地 zip）原地升级 Slipstream。
  升级过程严格保留 .env、runtime/（含 SQLite 数据库与备份）和 config/custom-rules.yaml。

选项:
  --tag <TAG>     指定更新到某个 Release 标签（例如 v1.4.0，默认 latest）
  --zip <FILE>    直接从本地 zip 包升级（离线升级或测试用）
  --from-webui    由 Web 管理控制台触发时使用：延迟 1 秒后台重启 slipstream-admin.service
  --skip-reload   仅覆盖代码文件，跳过容器/配置重载
  -h, --help      显示帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --tag)
      TARGET_TAG="${2:-}"
      shift
      ;;
    --zip)
      LOCAL_ZIP="${2:-}"
      shift
      ;;
    --from-webui)
      FROM_WEBUI=1
      ;;
    --skip-reload)
      SKIP_RELOAD=1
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

detect_arch() {
  local m
  m="$(uname -m)"
  case "$m" in
    x86_64|amd64) echo "amd64" ;;
    aarch64|arm64) echo "arm64" ;;
    *) echo "amd64" ;;
  esac
}

curl_with_fallback() {
  local url="$1"
  local out_file="${2:-}"
  local accept_header="${3:-application/vnd.github+json}"
  local -a base_args=(-fsSL --connect-timeout 8 --max-time 180 -H "Accept: ${accept_header}" -A "Slipstream-Updater")
  if [[ -n "${GITHUB_TOKEN:-}" ]]; then
    base_args+=(-H "Authorization: Bearer ${GITHUB_TOKEN}")
  fi
  if [[ -n "$out_file" ]]; then
    base_args+=(-o "$out_file")
  fi

  if [[ -n "${MIXED_PORT:-}" ]] && curl "${base_args[@]}" -x "http://127.0.0.1:${MIXED_PORT}" "$url" 2>/dev/null; then
    return 0
  fi
  if [[ -n "${SUB_FETCH_PROXY:-}" ]] && curl "${base_args[@]}" -x "${SUB_FETCH_PROXY}" "$url" 2>/dev/null; then
    return 0
  fi
  if curl "${base_args[@]}" "$url" 2>/dev/null; then
    return 0
  fi
  return 1
}

_UPD_TMP_DIR=""
_cleanup_self_update() {
  if [[ -n "${_UPD_TMP_DIR:-}" ]]; then
    rm -rf "${_UPD_TMP_DIR}"
  fi
}

install_updated_systemd_units() {
  if ! command -v systemctl >/dev/null 2>&1 || [[ ! -w /etc/systemd/system ]]; then
    return 0
  fi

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
    [[ -f "$src" ]] || continue
    dst="/etc/systemd/system/${unit_name}"
    : > "${dst}.tmp"
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line//__SLIPSTREAM_ROOT__/${SLIPSTREAM_ROOT}}"
      printf '%s\n' "$line" >> "${dst}.tmp"
    done < "$src"
    mv -f "${dst}.tmp" "$dst"
    chmod 644 "$dst"
  done

  systemctl daemon-reload >/dev/null 2>&1 || true
  systemctl enable --now slipstream-update.timer slipstream-health.timer slipstream-check-update.timer >/dev/null 2>&1 || true
}

main() {
  require_root
  load_env
  acquire_lock "${SLIPSTREAM_LOCK_DIR:-/var/lock}/slipstream-self-update.lock"

  local old_ver="0.0.0"
  [[ -f "${SLIPSTREAM_ROOT}/VERSION" ]] && old_ver="$(tr -d '[:space:]' < "${SLIPSTREAM_ROOT}/VERSION")"

  _UPD_TMP_DIR="$(mktemp -d)"
  trap _cleanup_self_update EXIT

  local zip_path=""
  if [[ -n "$LOCAL_ZIP" ]]; then
    if [[ ! -s "$LOCAL_ZIP" ]]; then
      log_error "指定的本地更新包不存在或为空: ${LOCAL_ZIP}"
      exit 1
    fi
    zip_path="$LOCAL_ZIP"
    log_info "使用本地更新包: ${zip_path}"
  else
    if [[ -z "${UPDATE_CHECK_REPO:-}" ]]; then
      log_error "未配置 UPDATE_CHECK_REPO，无法获取 GitHub Release。"
      exit 1
    fi
    local api_url
    if [[ -n "$TARGET_TAG" ]]; then
      api_url="https://api.github.com/repos/${UPDATE_CHECK_REPO}/releases/tags/${TARGET_TAG}"
    else
      api_url="https://api.github.com/repos/${UPDATE_CHECK_REPO}/releases/latest"
    fi

    local arch asset_name asset_api_url="" asset_browser_url="" rel_tag=""
    arch="$(detect_arch)"
    asset_name="slipstream-bundle-${arch}.zip"

    log_info "正在查询 Release 元数据: ${api_url}"
    local rel_json=""
    if rel_json="$(curl_with_fallback "$api_url")"; then
      rel_tag="$(printf '%s' "$rel_json" | jq -r '.tag_name // empty' 2>/dev/null || true)"
      asset_api_url="$(printf '%s' "$rel_json" | jq -r --arg n "$asset_name" '.assets[]? | select(.name == $n) | .url' 2>/dev/null | head -n1 || true)"
      asset_browser_url="$(printf '%s' "$rel_json" | jq -r --arg n "$asset_name" '.assets[]? | select(.name == $n) | .browser_download_url' 2>/dev/null | head -n1 || true)"
    fi

    # 若共享代理 IP 触发 GitHub API 限流，自动回退到免限流的直链下载（公开仓库无需 Token）
    if [[ -z "$asset_api_url" && -z "$asset_browser_url" ]]; then
      if [[ -n "$TARGET_TAG" ]]; then
        rel_tag="$TARGET_TAG"
        asset_browser_url="https://github.com/${UPDATE_CHECK_REPO}/releases/download/${TARGET_TAG}/${asset_name}"
      else
        rel_tag="latest"
        asset_browser_url="https://github.com/${UPDATE_CHECK_REPO}/releases/latest/download/${asset_name}"
      fi
      log_warn "GitHub API 查询受限或未返回资产信息，自动回退直链下载: ${asset_browser_url}"
    fi

    zip_path="${_UPD_TMP_DIR}/${asset_name}"
    log_info "正在下载 ${rel_tag} (${asset_name})..."
    if [[ -n "${GITHUB_TOKEN:-}" && -n "$asset_api_url" ]]; then
      curl_with_fallback "$asset_api_url" "$zip_path" "application/octet-stream"
    else
      curl_with_fallback "$asset_browser_url" "$zip_path" "application/octet-stream"
    fi

    if [[ ! -s "$zip_path" ]]; then
      log_error "下载更新包失败（文件为空）。"
      exit 1
    fi
  fi

  local extract_dir="${_UPD_TMP_DIR}/extracted"
  mkdir -p "$extract_dir"
  unzip -q "$zip_path" -d "$extract_dir"

  local src_root="${extract_dir}/slipstream"
  if [[ ! -f "${src_root}/VERSION" || ! -f "${src_root}/scripts/update.sh" || ! -f "${src_root}/webui/server.py" ]]; then
    log_error "更新包结构校验失败（缺少关键文件），已中止升级。"
    exit 1
  fi

  local new_ver
  new_ver="$(tr -d '[:space:]' < "${src_root}/VERSION")"
  log_info "更新包校验通过：v${old_ver} -> v${new_ver}，正在安全覆盖程序文件（保留 .env / runtime / custom-rules.yaml）..."

  cp -f "${src_root}/VERSION" "${SLIPSTREAM_ROOT}/VERSION"
  cp -f "${src_root}/docker-compose.yml" "${SLIPSTREAM_ROOT}/docker-compose.yml"
  cp -f "${src_root}/.env.example" "${SLIPSTREAM_ROOT}/.env.example"
  [[ -f "${src_root}/README.md" ]] && cp -f "${src_root}/README.md" "${SLIPSTREAM_ROOT}/README.md"
  cp -f "${src_root}/config/config.template.yaml" "${SLIPSTREAM_ROOT}/config/config.template.yaml"

  mkdir -p "${SLIPSTREAM_ROOT}/scripts/lib" "${SLIPSTREAM_ROOT}/systemd" "${SLIPSTREAM_ROOT}/webui"
  cp -f "${src_root}/scripts/"*.sh "${SLIPSTREAM_ROOT}/scripts/"
  cp -f "${src_root}/scripts/lib/"*.sh "${SLIPSTREAM_ROOT}/scripts/lib/"
  cp -f "${src_root}/systemd/"* "${SLIPSTREAM_ROOT}/systemd/"

  # 原子替换 webui 源码与构建产物
  cp -f "${src_root}/webui/server.py" "${SLIPSTREAM_ROOT}/webui/server.py"
  [[ -f "${src_root}/webui/db.py" ]] && cp -f "${src_root}/webui/db.py" "${SLIPSTREAM_ROOT}/webui/db.py"
  [[ -f "${src_root}/webui/index.html" ]] && cp -f "${src_root}/webui/index.html" "${SLIPSTREAM_ROOT}/webui/index.html"
  if [[ -d "${src_root}/webui/dist" ]]; then
    rm -rf "${SLIPSTREAM_ROOT}/webui/dist"
    cp -R "${src_root}/webui/dist" "${SLIPSTREAM_ROOT}/webui/dist"
  fi

  if [[ -d "${src_root}/offline/ruleset" ]]; then
    mkdir -p "${SLIPSTREAM_ROOT}/offline/ruleset"
    cp -f "${src_root}/offline/ruleset/"*.mrs "${SLIPSTREAM_ROOT}/offline/ruleset/" 2>/dev/null || true
  fi

  chmod +x "${SLIPSTREAM_ROOT}/scripts/"*.sh "${SLIPSTREAM_ROOT}/scripts/lib/"*.sh "${SLIPSTREAM_ROOT}/webui/server.py"

  if [[ "$SKIP_RELOAD" -eq 0 ]]; then
    if [[ -d "${src_root}/offline/images" ]] && command -v docker >/dev/null 2>&1; then
      local img_file
      for img_file in "${src_root}/offline/images/"*.tar "${src_root}/offline/images/"*.tar.gz "${src_root}/offline/images/"*.tgz; do
        [[ -f "$img_file" ]] || continue
        log_info "导入新版本离线镜像: $(basename "$img_file")..."
        docker load -i "$img_file" >/dev/null 2>&1 || true
      done
    fi

    install_updated_systemd_units

    if command -v systemctl >/dev/null 2>&1 && systemctl list-unit-files slipstream-admin.service >/dev/null 2>&1; then
      if [[ "$FROM_WEBUI" -eq 1 ]]; then
        log_info "已安排 1 秒后重启 slipstream-admin.service 以加载新版 Web 控制台..."
        nohup bash -c 'sleep 1 && systemctl restart slipstream-admin.service' >/dev/null 2>&1 &
      else
        log_info "正在重启 slipstream-admin.service..."
        systemctl restart slipstream-admin.service || true
      fi
    fi
  fi

  log_info "Slipstream 自更新完成：v${old_ver} -> v${new_ver}！"
  send_notify "info" "Slipstream 已更新至 v${new_ver}" "已从 v${old_ver} 安全升级至 v${new_ver}，配置文件与 SQLite 数据均已完整保留。"
}

main "$@"
