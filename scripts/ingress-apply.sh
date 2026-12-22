#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"

require_root
load_env

INGRESS_JSON="${SLIPSTREAM_ROOT}/runtime/ingress.json"
CADDYFILE="${SLIPSTREAM_ROOT}/runtime/caddy/Caddyfile"

if [[ ! -f "$INGRESS_JSON" ]]; then
  log_info "尚未配置内网反代（runtime/ingress.json 不存在），跳过 Caddy 操作。"
  exit 0
fi

ENABLED="$(jq -r 'if .config.enabled == true then "true" else "false" end' "$INGRESS_JSON" 2>/dev/null || echo "false")"
ROUTE_COUNT="$(jq -r '[.routes[]? | select(.enabled == true)] | length' "$INGRESS_JSON" 2>/dev/null || echo "0")"

if [[ "$ENABLED" != "true" || "$ROUTE_COUNT" -eq 0 ]]; then
  if docker inspect slipstream-caddy >/dev/null 2>&1; then
    log_info "内网反代已关闭或无启用域名，正在停止 slipstream-caddy 容器..."
    docker_compose --profile ingress stop slipstream-caddy >/dev/null 2>&1 || docker stop slipstream-caddy >/dev/null 2>&1 || true
    docker_compose --profile ingress rm -f slipstream-caddy >/dev/null 2>&1 || docker rm -f slipstream-caddy >/dev/null 2>&1 || true
    log_info "slipstream-caddy 已停止。"
  else
    log_info "内网反代未启用，slipstream-caddy 保持关闭。"
  fi
  exit 0
fi

if [[ ! -s "$CADDYFILE" ]]; then
  log_error "未找到有效的 Caddyfile: ${CADDYFILE}"
  exit 1
fi

mkdir -p "${SLIPSTREAM_ROOT}/runtime/caddy/data" "${SLIPSTREAM_ROOT}/runtime/caddy/config"

log_info "正在同步并启动 slipstream-caddy 容器（镜像: ${CADDY_IMAGE:-ghcr.io/caddybuilds/caddy-cloudflare:latest}）..."
docker_compose --profile ingress up -d slipstream-caddy

sleep 2
if docker inspect -f '{{.State.Running}}' slipstream-caddy 2>/dev/null | grep -qx 'true'; then
  log_info "正在校验并热重载 Caddyfile..."
  if docker exec slipstream-caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 \
    && docker exec slipstream-caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile; then
    log_info "slipstream-caddy 配置生效（当前 ${ROUTE_COUNT} 条内网域名映射）。"
  else
    log_warn "Caddy 热重载返回异常，尝试重启容器以加载最新配置..."
    docker restart slipstream-caddy >/dev/null 2>&1 || true
    sleep 2
  fi
else
  log_error "slipstream-caddy 启动失败，最近日志如下："
  docker logs --tail 30 slipstream-caddy 2>&1 || true
  exit 1
fi
