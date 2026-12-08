#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"

PLATFORM="linux/amd64"
OUTPUT_PATH=""
PROXY_URL=""
SKIP_IMAGES=0
SKIP_RULESET=0
PRIMARY_SUB_FILE=""
BACKUP_SUB_FILE=""

usage() {
  cat <<'EOF'
用法: pack-release.sh [选项]
  在可访问 Docker Hub / GitHub 的机器上打包离线部署 zip，便于在中国大陆网络下的 Debian VM 一键部署。

选项:
  --platform <arch>        目标容器架构，默认 linux/amd64（也支持 linux/arm64）
  -o, --output <file>      输出 zip 路径（默认 dist/slipstream-bundle-<arch>.zip）
  --proxy <url>            拉取规则集时使用的代理（例如 http://127.0.0.1:7890）
  --primary-sub <file>     可选：将本地已下载的主订阅 YAML 打入 offline/providers/primary.yaml
  --backup-sub <file>      可选：将本地已下载的备用订阅 YAML 打入 offline/providers/backup.yaml
  --skip-images            跳过 Docker 镜像拉取与导出（仅打包代码与规则集）
  --skip-ruleset           跳过 .mrs 规则集预下载
  -h, --help               显示帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --platform)
      PLATFORM="${2:-}"
      shift
      ;;
    -o|--output)
      OUTPUT_PATH="${2:-}"
      shift
      ;;
    --proxy)
      PROXY_URL="${2:-}"
      shift
      ;;
    --primary-sub)
      PRIMARY_SUB_FILE="${2:-}"
      shift
      ;;
    --backup-sub)
      BACKUP_SUB_FILE="${2:-}"
      shift
      ;;
    --skip-images)
      SKIP_IMAGES=1
      ;;
    --skip-ruleset)
      SKIP_RULESET=1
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

load_pack_defaults() {
  local env_src=""
  if [[ -f "${SLIPSTREAM_ROOT}/.env" ]]; then
    env_src="${SLIPSTREAM_ROOT}/.env"
  elif [[ -f "${SLIPSTREAM_ROOT}/.env.example" ]]; then
    env_src="${SLIPSTREAM_ROOT}/.env.example"
  fi

  if [[ -n "$env_src" ]]; then
    # 仅提取打包所需字段，避免意外覆盖调用方外部环境变量
    local line key val
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      [[ -z "$line" || "$line" == \#* || "$line" != *=* ]] && continue
      key="${line%%=*}"
      val="${line#*=}"
      case "$key" in
        MIHOMO_IMAGE) : "${MIHOMO_IMAGE:=$val}" ;;
        METACUBEXD_IMAGE) : "${METACUBEXD_IMAGE:=$val}" ;;
        RULESET_BASE) : "${RULESET_BASE:=$val}" ;;
        SUB_FETCH_PROXY) : "${SUB_FETCH_PROXY:=$val}" ;;
      esac
    done < "$env_src"
  fi

  : "${MIHOMO_IMAGE:=metacubex/mihomo:v1.19.34}"
  : "${METACUBEXD_IMAGE:=ghcr.io/metacubex/metacubexd:latest}"
  : "${RULESET_BASE:=https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo}"
  RULESET_BASE="${RULESET_BASE%/}"

  if [[ -z "$PROXY_URL" && -n "${SUB_FETCH_PROXY:-}" ]]; then
    PROXY_URL="${SUB_FETCH_PROXY}"
  fi
}

download_ruleset_file() {
  local url="$1"
  local dest="$2"
  local name="$3"
  local -a args=(-fsSL --connect-timeout 10 --max-time 60 -o "$dest")
  if [[ -n "$PROXY_URL" ]]; then
    args+=(-x "$PROXY_URL")
  fi

  log_info "下载规则集 ${name}..."
  curl "${args[@]}" "$url"
  local size
  size="$(wc -c < "$dest" | tr -d '[:space:]')"
  if [[ -z "$size" || "$size" -le 16 ]]; then
    log_error "规则集 ${name} 大小异常 (${size:-0} bytes)，请检查网络或代理。"
    return 1
  fi
}

_PACK_TMP_DIR=""
_cleanup_pack() {
  if [[ -n "${_PACK_TMP_DIR:-}" ]]; then
    rm -rf "${_PACK_TMP_DIR}"
  fi
}

main() {
  load_pack_defaults

  if ! command -v zip >/dev/null 2>&1; then
    log_error "未找到 zip 命令，请先安装 zip。"
    exit 1
  fi

  local arch_tag="${PLATFORM#*/}"
  if [[ -z "$OUTPUT_PATH" ]]; then
    OUTPUT_PATH="${SLIPSTREAM_ROOT}/dist/slipstream-bundle-${arch_tag}.zip"
  fi
  if [[ "$OUTPUT_PATH" != /* ]]; then
    OUTPUT_PATH="$(pwd)/${OUTPUT_PATH}"
  fi

  mkdir -p "$(dirname "$OUTPUT_PATH")"

  _PACK_TMP_DIR="$(mktemp -d)"
  trap _cleanup_pack EXIT

  local bundle_root="${_PACK_TMP_DIR}/slipstream"
  mkdir -p "${bundle_root}/config" "${bundle_root}/scripts/lib" "${bundle_root}/systemd" "${bundle_root}/webui" "${bundle_root}/tests" "${bundle_root}/runtime" "${bundle_root}/offline"

  log_info "复制项目文件（排除 .env / .git / runtime 运行时数据）..."
  cp -f "${SLIPSTREAM_ROOT}/.env.example" "${bundle_root}/"
  cp -f "${SLIPSTREAM_ROOT}/.gitignore" "${bundle_root}/"
  cp -f "${SLIPSTREAM_ROOT}/docker-compose.yml" "${bundle_root}/"
  [[ -f "${SLIPSTREAM_ROOT}/VERSION" ]] && cp -f "${SLIPSTREAM_ROOT}/VERSION" "${bundle_root}/"
  [[ -f "${SLIPSTREAM_ROOT}/README.md" ]] && cp -f "${SLIPSTREAM_ROOT}/README.md" "${bundle_root}/"
  cp -f "${SLIPSTREAM_ROOT}/config/"* "${bundle_root}/config/"
  cp -f "${SLIPSTREAM_ROOT}/scripts/"*.sh "${bundle_root}/scripts/"
  cp -f "${SLIPSTREAM_ROOT}/scripts/lib/"*.sh "${bundle_root}/scripts/lib/"
  cp -f "${SLIPSTREAM_ROOT}/systemd/"* "${bundle_root}/systemd/"
  if [[ -d "${SLIPSTREAM_ROOT}/webui" ]]; then
    cp -f "${SLIPSTREAM_ROOT}/webui/server.py" "${bundle_root}/webui/"
    [[ -f "${SLIPSTREAM_ROOT}/webui/db.py" ]] && cp -f "${SLIPSTREAM_ROOT}/webui/db.py" "${bundle_root}/webui/"
    [[ -f "${SLIPSTREAM_ROOT}/webui/index.html" ]] && cp -f "${SLIPSTREAM_ROOT}/webui/index.html" "${bundle_root}/webui/"
    if [[ -d "${SLIPSTREAM_ROOT}/webui/dist" ]]; then
      cp -R "${SLIPSTREAM_ROOT}/webui/dist" "${bundle_root}/webui/dist"
    fi
  fi
  [[ -d "${SLIPSTREAM_ROOT}/tests" ]] && cp -f "${SLIPSTREAM_ROOT}/tests/"*.sh "${bundle_root}/tests/" 2>/dev/null || true

  chmod +x "${bundle_root}/scripts/"*.sh "${bundle_root}/scripts/lib/"*.sh
  chmod +x "${bundle_root}/webui/server.py" 2>/dev/null || true
  chmod +x "${bundle_root}/tests/"*.sh 2>/dev/null || true

  if [[ "$SKIP_IMAGES" -eq 0 ]]; then
    if ! command -v docker >/dev/null 2>&1; then
      log_error "未找到 docker 命令。如需跳过镜像打包请传入 --skip-images。"
      exit 1
    fi
    mkdir -p "${bundle_root}/offline/images"
    log_info "拉取目标架构 (${PLATFORM}) 镜像: ${MIHOMO_IMAGE}"
    docker pull --platform "${PLATFORM}" "${MIHOMO_IMAGE}"
    log_info "拉取目标架构 (${PLATFORM}) 镜像: ${METACUBEXD_IMAGE}"
    docker pull --platform "${PLATFORM}" "${METACUBEXD_IMAGE}"

    local img_tar="${bundle_root}/offline/images/slipstream-images.tar.gz"
    log_info "导出离线镜像包至 offline/images/slipstream-images.tar.gz..."
    docker save "${MIHOMO_IMAGE}" "${METACUBEXD_IMAGE}" | gzip -c > "$img_tar"
    if [[ ! -s "$img_tar" ]]; then
      log_error "离线镜像包导出失败（文件为空）。"
      exit 1
    fi
  else
    log_info "已启用 --skip-images，跳过离线镜像导出。"
  fi

  if [[ "$SKIP_RULESET" -eq 0 ]]; then
    mkdir -p "${bundle_root}/offline/ruleset"
    download_ruleset_file "${RULESET_BASE}/geosite/private.mrs" "${bundle_root}/offline/ruleset/private.mrs" "private.mrs"
    download_ruleset_file "${RULESET_BASE}/geosite/cn.mrs" "${bundle_root}/offline/ruleset/cn.mrs" "cn.mrs"
    download_ruleset_file "${RULESET_BASE}/geosite/category-ai-%21cn.mrs" "${bundle_root}/offline/ruleset/ai.mrs" "ai.mrs"
    download_ruleset_file "${RULESET_BASE}/geosite/geolocation-%21cn.mrs" "${bundle_root}/offline/ruleset/geolocation-not-cn.mrs" "geolocation-not-cn.mrs"
    download_ruleset_file "${RULESET_BASE}/geoip/private.mrs" "${bundle_root}/offline/ruleset/private-ip.mrs" "private-ip.mrs"
    download_ruleset_file "${RULESET_BASE}/geoip/cn.mrs" "${bundle_root}/offline/ruleset/cn-ip.mrs" "cn-ip.mrs"
  else
    log_info "已启用 --skip-ruleset，跳过规则集预下载。"
  fi

  if [[ -n "$PRIMARY_SUB_FILE" ]]; then
    if [[ ! -s "$PRIMARY_SUB_FILE" ]]; then
      log_error "指定的主订阅文件不存在或为空: ${PRIMARY_SUB_FILE}"
      exit 1
    fi
    mkdir -p "${bundle_root}/offline/providers"
    cp -f "$PRIMARY_SUB_FILE" "${bundle_root}/offline/providers/primary.yaml"
    log_info "已打入离线主订阅: offline/providers/primary.yaml"
  fi

  if [[ -n "$BACKUP_SUB_FILE" ]]; then
    if [[ ! -s "$BACKUP_SUB_FILE" ]]; then
      log_error "指定的备用订阅文件不存在或为空: ${BACKUP_SUB_FILE}"
      exit 1
    fi
    mkdir -p "${bundle_root}/offline/providers"
    cp -f "$BACKUP_SUB_FILE" "${bundle_root}/offline/providers/backup.yaml"
    log_info "已打入离线备用订阅: offline/providers/backup.yaml"
  fi

  cat > "${bundle_root}/offline/manifest.txt" <<EOF
created_at=$(date -u '+%Y-%m-%dT%H:%M:%SZ')
platform=${PLATFORM}
mihomo_image=${MIHOMO_IMAGE}
metacubexd_image=${METACUBEXD_IMAGE}
skip_images=${SKIP_IMAGES}
skip_ruleset=${SKIP_RULESET}
EOF

  rm -f "$OUTPUT_PATH"
  log_info "正在生成 zip 部署包: ${OUTPUT_PATH}"
  (cd "${_PACK_TMP_DIR}" && zip -rq "$OUTPUT_PATH" slipstream)

  local out_size
  out_size="$(du -h "$OUTPUT_PATH" | awk '{print $1}')"
  log_info "离线部署包生成完成: ${OUTPUT_PATH} (${out_size})"
}

main "$@"
