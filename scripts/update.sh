#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"
# shellcheck source=scripts/lib/notify.sh
source "${SCRIPT_DIR}/lib/notify.sh"

INIT_MODE=0
FORCE_RELOAD=0
SKIP_FETCH=0

usage() {
  cat <<'EOF'
用法: update.sh [选项]
  --init        初始化模式：渲染配置、预拉取资产并执行 mihomo -t 预检，不触发 API 热重载
  --force       强制重新加载配置（即使 config.yaml 哈希未变化）
  --skip-fetch  跳过订阅与规则集拉取，仅基于现有缓存渲染并校验配置
  -h, --help    显示帮助信息
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --init)
      INIT_MODE=1
      ;;
    --force)
      FORCE_RELOAD=1
      ;;
    --skip-fetch)
      SKIP_FETCH=1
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

USE_SUBSCRIPTIONS_JSON=0
ACTIVE_SUB_SLUGS=()
ACTIVE_SUB_NAMES=()
ACTIVE_SUB_URLS=()
ACTIVE_SUB_MODES=()
ACTIVE_SUB_PROXIES=()

load_active_subscriptions() {
  local subs_file="${SLIPSTREAM_ROOT}/runtime/subscriptions.json"
  if [[ ! -f "$subs_file" ]]; then
    USE_SUBSCRIPTIONS_JSON=0
    return 0
  fi

  USE_SUBSCRIPTIONS_JSON=1
  ACTIVE_SUB_SLUGS=()
  ACTIVE_SUB_NAMES=()
  ACTIVE_SUB_URLS=()
  ACTIVE_SUB_MODES=()
  ACTIVE_SUB_PROXIES=()

  local line slug name url mode proxy
  while IFS=$'\t' read -r slug name url mode proxy; do
    [[ -n "$slug" && -n "$url" ]] || continue
    ACTIVE_SUB_SLUGS+=("$slug")
    ACTIVE_SUB_NAMES+=("$name")
    ACTIVE_SUB_URLS+=("$url")
    ACTIVE_SUB_MODES+=("${mode:-auto}")
    ACTIVE_SUB_PROXIES+=("$proxy")
  done < <(jq -r '.[] | select(.enabled == true) | [.slug, .name, .url, (.fetch_mode // "auto"), (.fetch_proxy // "")] | @tsv' "$subs_file" 2>/dev/null || true)
}

sanitize_group_name() {
  local raw="$1"
  local fallback="$2"
  local cleaned
  cleaned="$(printf '%s' "$raw" | tr -d '"'\''\\[],:\r\n')"
  if [[ -z "$cleaned" ]]; then
    printf 'Auto-%s' "$fallback"
  else
    printf 'Auto-%s' "$cleaned"
  fi
}

render_config() {
  local template_file="${SLIPSTREAM_ROOT}/config/config.template.yaml"
  local custom_rules_file="${SLIPSTREAM_ROOT}/config/custom-rules.yaml"
  local output_file="$1"

  if [[ ! -f "$template_file" ]]; then
    log_error "未找到配置模板: ${template_file}"
    return 1
  fi

  local has_subs=0
  if [[ "$USE_SUBSCRIPTIONS_JSON" -eq 1 ]]; then
    if [[ "${#ACTIVE_SUB_SLUGS[@]}" -gt 0 ]]; then
      has_subs=1
    fi
  elif [[ -n "${SUB_URL_PRIMARY}" ]]; then
    has_subs=1
  fi

  if [[ "$has_subs" -eq 0 ]]; then
    log_warn "尚未配置启用的机场订阅，将以待配置直连模式渲染 config.yaml（启动后可在 Web 管理控制台添加机场）。"
    local tmp_standby="${output_file}.render"
    local envsubst_out="${output_file}.envsubst"
    local whitelist='${MIXED_PORT} ${IPV6_ENABLE} ${API_PORT} ${API_SECRET} ${RULESET_BASE}'
    envsubst "$whitelist" < "$template_file" > "$envsubst_out"

    : > "$tmp_standby"
    local in_skip_section=0
    local line trimmed
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      case "$line" in
        "proxy-providers:")
          in_skip_section=1
          continue
          ;;
        "proxy-groups:")
          in_skip_section=1
          cat >> "$tmp_standby" <<'EOF'
proxy-groups:
  - name: Proxy
    type: select
    proxies: [DIRECT]
  - name: AI
    type: select
    proxies: [DIRECT]
  - name: Direct
    type: select
    proxies: [DIRECT]
EOF
          continue
          ;;
        "rule-providers:")
          in_skip_section=0
          printf '%s\n' "$line" >> "$tmp_standby"
          continue
          ;;
      esac
      if [[ "$in_skip_section" -eq 1 ]]; then
        continue
      fi
      case "$line" in
        *"# __CUSTOM_RULES_ANCHOR__"*)
          if [[ -f "$custom_rules_file" ]]; then
            local rule_line
            while IFS= read -r rule_line || [[ -n "$rule_line" ]]; do
              rule_line="${rule_line%$'\r'}"
              trimmed="${rule_line#"${rule_line%%[![:space:]]*}"}"
              if [[ -z "$trimmed" || "$trimmed" == \#* ]]; then
                continue
              fi
              printf '  %s\n' "$trimmed" >> "$tmp_standby"
            done < "$custom_rules_file"
          fi
          ;;
        *)
          printf '%s\n' "$line" >> "$tmp_standby"
          ;;
      esac
    done < "$envsubst_out"

    rm -f "$envsubst_out"
    mv -f "$tmp_standby" "$output_file"
    return 0
  fi

  if [[ "$USE_SUBSCRIPTIONS_JSON" -eq 1 ]]; then
    local envsubst_out="${output_file}.envsubst"
    local whitelist='${MIXED_PORT} ${IPV6_ENABLE} ${API_PORT} ${API_SECRET} ${RULESET_BASE}'
    envsubst "$whitelist" < "$template_file" > "$envsubst_out"

    local tmp_multi="${output_file}.render"
    : > "$tmp_multi"

    local -a group_names=()
    local uses_csv="" proxies_csv=""
    local i gname
    for ((i = 0; i < ${#ACTIVE_SUB_SLUGS[@]}; i++)); do
      gname="$(sanitize_group_name "${ACTIVE_SUB_NAMES[$i]}" "${ACTIVE_SUB_SLUGS[$i]}")"
      # 防止同名机场冲突
      local dup=0 existing
      for existing in "${group_names[@]+"${group_names[@]}"}"; do
        if [[ "$existing" == "$gname" ]]; then
          dup=1
          break
        fi
      done
      if [[ "$dup" -eq 1 ]]; then
        gname="${gname}-${ACTIVE_SUB_SLUGS[$i]}"
      fi
      group_names+=("$gname")
      if [[ -n "$uses_csv" ]]; then
        uses_csv="${uses_csv}, ${ACTIVE_SUB_SLUGS[$i]}"
        proxies_csv="${proxies_csv}, \"${gname}\""
      else
        uses_csv="${ACTIVE_SUB_SLUGS[$i]}"
        proxies_csv="\"${gname}\""
      fi
    done

    local in_skip_section=0
    local line trimmed
    while IFS= read -r line || [[ -n "$line" ]]; do
      line="${line%$'\r'}"
      case "$line" in
        "proxy-providers:")
          in_skip_section=1
          printf 'proxy-providers:\n' >> "$tmp_multi"
          for ((i = 0; i < ${#ACTIVE_SUB_SLUGS[@]}; i++)); do
            if [[ "$i" -eq 0 ]]; then
              cat >> "$tmp_multi" <<EOF
  ${ACTIVE_SUB_SLUGS[$i]}:
    type: http
    url: "${ACTIVE_SUB_URLS[$i]}"
    path: ./providers/${ACTIVE_SUB_SLUGS[$i]}.yaml
    interval: 21600
    health-check: &hc
      enable: true
      url: http://cp.cloudflare.com/generate_204
      interval: 300
EOF
            else
              cat >> "$tmp_multi" <<EOF
  ${ACTIVE_SUB_SLUGS[$i]}:
    type: http
    url: "${ACTIVE_SUB_URLS[$i]}"
    path: ./providers/${ACTIVE_SUB_SLUGS[$i]}.yaml
    interval: 21600
    health-check: *hc
EOF
            fi
          done
          continue
          ;;
        "proxy-groups:")
          in_skip_section=1
          cat >> "$tmp_multi" <<EOF
proxy-groups:
  - name: Proxy
    type: select
    proxies: [${proxies_csv}, Manual, DIRECT]
EOF
          for ((i = 0; i < ${#ACTIVE_SUB_SLUGS[@]}; i++)); do
            cat >> "$tmp_multi" <<EOF
  - name: "${group_names[$i]}"
    type: fallback
    use: [${ACTIVE_SUB_SLUGS[$i]}]
    exclude-filter: "(?i)(剩余|流量|过期|到期|官网|重置|通知|群组)"
    url: http://cp.cloudflare.com/generate_204
    interval: 300
    lazy: false
EOF
          done
          cat >> "$tmp_multi" <<EOF
  - name: Manual
    type: select
    use: [${uses_csv}]
  - name: AI
    type: url-test
    use: [${uses_csv}]
    filter: "(?i)(美|US|United States|日本|JP|Japan|新加坡|SG|Singapore)"
    exclude-filter: "(?i)(剩余|流量|过期|到期|官网|重置|通知|群组)"
    url: http://cp.cloudflare.com/generate_204
    interval: 300
    tolerance: 50
  - name: Direct
    type: select
    proxies: [DIRECT]
EOF
          continue
          ;;
        "rule-providers:")
          in_skip_section=0
          printf '%s\n' "$line" >> "$tmp_multi"
          continue
          ;;
      esac
      if [[ "$in_skip_section" -eq 1 ]]; then
        continue
      fi
      case "$line" in
        *"# __CUSTOM_RULES_ANCHOR__"*)
          if [[ -f "$custom_rules_file" ]]; then
            local rule_line
            while IFS= read -r rule_line || [[ -n "$rule_line" ]]; do
              rule_line="${rule_line%$'\r'}"
              trimmed="${rule_line#"${rule_line%%[![:space:]]*}"}"
              if [[ -z "$trimmed" || "$trimmed" == \#* ]]; then
                continue
              fi
              printf '  %s\n' "$trimmed" >> "$tmp_multi"
            done < "$custom_rules_file"
          fi
          ;;
        *)
          printf '%s\n' "$line" >> "$tmp_multi"
          ;;
      esac
    done < "$envsubst_out"

    rm -f "$envsubst_out"
    mv -f "$tmp_multi" "$output_file"
    return 0
  fi

  local provider_uses proxy_subgroups
  if [[ -n "${SUB_URL_BACKUP}" ]]; then
    provider_uses="[primary, backup]"
    proxy_subgroups="[Auto-Primary, Auto-Backup, Manual, DIRECT]"
  else
    provider_uses="[primary]"
    proxy_subgroups="[Auto-Primary, Manual, DIRECT]"
  fi
  export PROVIDER_USES="$provider_uses"
  export PROXY_SUBGROUPS="$proxy_subgroups"

  local envsubst_out="${output_file}.envsubst"
  local whitelist='${MIXED_PORT} ${IPV6_ENABLE} ${API_PORT} ${API_SECRET} ${SUB_URL_PRIMARY} ${SUB_URL_BACKUP} ${RULESET_BASE} ${PROVIDER_USES} ${PROXY_SUBGROUPS}'
  envsubst "$whitelist" < "$template_file" > "$envsubst_out"

  local tmp_out="${output_file}.render"
  : > "$tmp_out"

  local line trimmed
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    case "$line" in
      "# __BACKUP_PROVIDER_ANCHOR__")
        if [[ -n "${SUB_URL_BACKUP}" ]]; then
          cat >> "$tmp_out" <<EOF
  backup:
    type: http
    url: "${SUB_URL_BACKUP}"
    path: ./providers/backup.yaml
    interval: 21600
    health-check: *hc
EOF
        fi
        ;;
      "# __BACKUP_GROUP_ANCHOR__")
        if [[ -n "${SUB_URL_BACKUP}" ]]; then
          cat >> "$tmp_out" <<'EOF'
  - name: Auto-Backup
    type: fallback
    use: [backup]
    exclude-filter: "(?i)(剩余|流量|过期|到期|官网|重置|通知|群组)"
    url: http://cp.cloudflare.com/generate_204
    interval: 300
    lazy: false
EOF
        fi
        ;;
      *"# __CUSTOM_RULES_ANCHOR__"*)
        if [[ -f "$custom_rules_file" ]]; then
          local rule_line
          while IFS= read -r rule_line || [[ -n "$rule_line" ]]; do
            rule_line="${rule_line%$'\r'}"
            trimmed="${rule_line#"${rule_line%%[![:space:]]*}"}"
            if [[ -z "$trimmed" || "$trimmed" == \#* ]]; then
              continue
            fi
            printf '  %s\n' "$trimmed" >> "$tmp_out"
          done < "$custom_rules_file"
        fi
        ;;
      *)
        printf '%s\n' "$line" >> "$tmp_out"
        ;;
    esac
  done < "$envsubst_out"

  rm -f "$envsubst_out"
  mv -f "$tmp_out" "$output_file"
}

validate_downloaded_asset() {
  local file_path="$1"
  local kind="$2"

  if [[ ! -s "$file_path" ]]; then
    return 1
  fi

  case "$kind" in
    yaml)
      if grep -qiE '<html|<!doctype[[:space:]]+html' "$file_path"; then
        return 1
      fi
      ;;
    mrs)
      local size
      size="$(wc -c < "$file_path" | tr -d '[:space:]')"
      if [[ -z "$size" || "$size" -le 16 ]]; then
        return 1
      fi
      ;;
    *)
      return 1
      ;;
  esac
  return 0
}

fetch_with_curl() {
  local url="$1"
  local out="$2"
  local proxy="${3:-}"
  local -a args=(
    -fsSL
    --connect-timeout 8
    --max-time 30
    -A "clash-verge/v2.0.0"
    -o "$out"
  )
  if [[ -n "$proxy" ]]; then
    args+=(-x "$proxy")
  fi
  curl "${args[@]}" "$url"
}

fetch_asset() {
  local url="$1"
  local dest="$2"
  local kind="$3"
  local name="$4"
  local mode_override="${5:-${SUB_FETCH_MODE}}"
  local proxy_override="${6:-${SUB_FETCH_PROXY}}"
  local tmp_dl="${dest}.dl"

  local proxy_candidate=""
  if [[ -n "$proxy_override" ]]; then
    proxy_candidate="$proxy_override"
  elif [[ "$INIT_MODE" -eq 0 ]]; then
    proxy_candidate="http://127.0.0.1:${MIXED_PORT}"
  fi

  local downloaded=0
  local -a candidate_urls=("$url")
  if [[ "$url" == https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/* ]]; then
    local rel_path="${url#https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/}"
    candidate_urls+=(
      "https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/${rel_path}"
      "https://fastly.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/geo/${rel_path}"
    )
  fi

  local try_url
  for try_url in "${candidate_urls[@]}"; do
    case "${mode_override}" in
      direct)
        if fetch_with_curl "$try_url" "$tmp_dl" "" 2>/dev/null && validate_downloaded_asset "$tmp_dl" "$kind"; then
          downloaded=1
          break
        fi
        ;;
      proxy)
        if [[ -n "$proxy_candidate" ]] && fetch_with_curl "$try_url" "$tmp_dl" "$proxy_candidate" 2>/dev/null && validate_downloaded_asset "$tmp_dl" "$kind"; then
          downloaded=1
          break
        fi
        ;;
      auto)
        if fetch_with_curl "$try_url" "$tmp_dl" "" 2>/dev/null && validate_downloaded_asset "$tmp_dl" "$kind"; then
          downloaded=1
          break
        elif [[ -n "$proxy_candidate" ]] && fetch_with_curl "$try_url" "$tmp_dl" "$proxy_candidate" 2>/dev/null && validate_downloaded_asset "$tmp_dl" "$kind"; then
          downloaded=1
          break
        fi
        ;;
    esac
  done

  if [[ "$downloaded" -eq 1 ]]; then
    mv -f "$tmp_dl" "$dest"
    log_info "已拉取 ${name}"
    return 0
  fi

  rm -f "$tmp_dl"
  if [[ -s "$dest" ]]; then
    log_warn "拉取 ${name} 失败，沿用已有本地缓存。"
    return 0
  fi

  log_error "拉取 ${name} 失败且无可用本地缓存 (${url})。如机场/GitHub 无法直连，请在 .env 中配置 SUB_FETCH_PROXY 或 RULESET_BASE 镜像。"
  return 1
}

fetch_all_assets() {
  local staging_dir="$1"

  if [[ "$USE_SUBSCRIPTIONS_JSON" -eq 1 ]]; then
    local i
    for ((i = 0; i < ${#ACTIVE_SUB_SLUGS[@]}; i++)); do
      fetch_asset \
        "${ACTIVE_SUB_URLS[$i]}" \
        "${staging_dir}/providers/${ACTIVE_SUB_SLUGS[$i]}.yaml" \
        "yaml" \
        "机场订阅 ${ACTIVE_SUB_NAMES[$i]} (${ACTIVE_SUB_SLUGS[$i]}.yaml)" \
        "${ACTIVE_SUB_MODES[$i]}" \
        "${ACTIVE_SUB_PROXIES[$i]}"
    done
  else
    if [[ -n "${SUB_URL_PRIMARY}" ]]; then
      fetch_asset "${SUB_URL_PRIMARY}" "${staging_dir}/providers/primary.yaml" "yaml" "主订阅 (primary.yaml)"
    fi
    if [[ -n "${SUB_URL_BACKUP}" ]]; then
      fetch_asset "${SUB_URL_BACKUP}" "${staging_dir}/providers/backup.yaml" "yaml" "备用订阅 (backup.yaml)"
    fi
  fi

  fetch_asset "${RULESET_BASE}/geosite/private.mrs" "${staging_dir}/ruleset/private.mrs" "mrs" "规则集 private.mrs"
  fetch_asset "${RULESET_BASE}/geosite/cn.mrs" "${staging_dir}/ruleset/cn.mrs" "mrs" "规则集 cn.mrs"
  fetch_asset "${RULESET_BASE}/geosite/category-ai-%21cn.mrs" "${staging_dir}/ruleset/ai.mrs" "mrs" "规则集 ai.mrs"
  fetch_asset "${RULESET_BASE}/geosite/geolocation-%21cn.mrs" "${staging_dir}/ruleset/geolocation-not-cn.mrs" "mrs" "规则集 geolocation-not-cn.mrs"
  fetch_asset "${RULESET_BASE}/geoip/private.mrs" "${staging_dir}/ruleset/private-ip.mrs" "mrs" "规则集 private-ip.mrs"
  fetch_asset "${RULESET_BASE}/geoip/cn.mrs" "${staging_dir}/ruleset/cn-ip.mrs" "mrs" "规则集 cn-ip.mrs"
}

verify_staging_assets() {
  local staging_dir="$1"
  local -a required_files=(
    "${staging_dir}/ruleset/private.mrs"
    "${staging_dir}/ruleset/cn.mrs"
    "${staging_dir}/ruleset/ai.mrs"
    "${staging_dir}/ruleset/geolocation-not-cn.mrs"
    "${staging_dir}/ruleset/private-ip.mrs"
    "${staging_dir}/ruleset/cn-ip.mrs"
  )
  if [[ "$USE_SUBSCRIPTIONS_JSON" -eq 1 ]]; then
    local slug
    for slug in "${ACTIVE_SUB_SLUGS[@]+"${ACTIVE_SUB_SLUGS[@]}"}"; do
      required_files+=("${staging_dir}/providers/${slug}.yaml")
    done
  else
    if [[ -n "${SUB_URL_PRIMARY}" ]]; then
      required_files+=("${staging_dir}/providers/primary.yaml")
    fi
    if [[ -n "${SUB_URL_BACKUP}" ]]; then
      required_files+=("${staging_dir}/providers/backup.yaml")
    fi
  fi

  local f
  for f in "${required_files[@]}"; do
    if [[ ! -s "$f" ]]; then
      log_error "缺少预检所需资产文件: ${f}"
      return 1
    fi
  done
}

rotate_and_backup_config() {
  local live_config="${SLIPSTREAM_ROOT}/runtime/config.yaml"
  local backup_dir="${SLIPSTREAM_ROOT}/runtime/backups"
  if [[ ! -f "$live_config" ]]; then
    return 0
  fi

  local stamp backup_path suffix=0
  stamp="$(date '+%Y%m%d-%H%M%S')"
  backup_path="${backup_dir}/config.${stamp}.yaml"
  while [[ -e "$backup_path" ]]; do
    suffix=$((suffix + 1))
    backup_path="${backup_dir}/config.${stamp}-${suffix}.yaml"
  done

  cp -f "$live_config" "$backup_path"
  chmod 600 "$backup_path"

  local -a backups=()
  while IFS= read -r b; do
    [[ -n "$b" ]] && backups+=("$b")
  done < <(ls -1t "${backup_dir}"/config.*.yaml 2>/dev/null || true)

  if [[ "${#backups[@]}" -gt 5 ]]; then
    local i
    for ((i = 5; i < ${#backups[@]}; i++)); do
      rm -f "${backups[$i]}"
    done
  fi
}

latest_backup_file() {
  local backup_dir="${SLIPSTREAM_ROOT}/runtime/backups"
  ls -1t "${backup_dir}"/config.*.yaml 2>/dev/null | head -n1 || true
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

refresh_providers_only() {
  local failed=0
  local -a providers=()
  if [[ "$USE_SUBSCRIPTIONS_JSON" -eq 1 ]]; then
    local slug
    for slug in "${ACTIVE_SUB_SLUGS[@]+"${ACTIVE_SUB_SLUGS[@]}"}"; do
      providers+=("$slug")
    done
  else
    if [[ -n "${SUB_URL_PRIMARY}" ]]; then
      providers+=("primary")
    fi
    if [[ -n "${SUB_URL_BACKUP}" ]]; then
      providers+=("backup")
    fi
  fi

  local p code
  for p in "${providers[@]}"; do
    code="$(curl -sS --connect-timeout 3 --max-time 15 -o /dev/null -w "%{http_code}" \
      -X PUT "http://127.0.0.1:${API_PORT}/providers/proxies/${p}" \
      -H "Authorization: Bearer ${API_SECRET}" || echo "000")"
    if [[ ! "$code" =~ ^2[0-9]{2}$ ]]; then
      log_warn "无感刷新 proxy-provider (${p}) 返回 HTTP ${code}"
      failed=1
    fi
  done

  local -a rules=("private" "cn" "ai" "geolocation-not-cn" "private-ip" "cn-ip")
  local r
  for r in "${rules[@]}"; do
    code="$(curl -sS --connect-timeout 3 --max-time 15 -o /dev/null -w "%{http_code}" \
      -X PUT "http://127.0.0.1:${API_PORT}/providers/rules/${r}" \
      -H "Authorization: Bearer ${API_SECRET}" || echo "000")"
    if [[ ! "$code" =~ ^2[0-9]{2}$ ]]; then
      log_warn "无感刷新 rule-provider (${r}) 返回 HTTP ${code}"
      failed=1
    fi
  done

  return "$failed"
}

dir_has_changes() {
  local src_dir="$1"
  local dst_dir="$2"
  local f base dst_file
  for f in "${src_dir}"/*; do
    [[ -e "$f" ]] || continue
    base="$(basename "$f")"
    dst_file="${dst_dir}/${base}"
    if [[ ! -f "$dst_file" ]]; then
      return 0
    fi
    if [[ "$(file_sha256 "$f")" != "$(file_sha256 "$dst_file")" ]]; then
      return 0
    fi
  done
  return 1
}

sync_dir_files() {
  local src_dir="$1"
  local dst_dir="$2"
  local f
  for f in "${src_dir}"/*; do
    [[ -e "$f" ]] || continue
    mv -f "$f" "${dst_dir}/$(basename "$f")"
  done
}

_SLIPSTREAM_STAGING_DIR=""
_cleanup_staging() {
  if [[ -n "${_SLIPSTREAM_STAGING_DIR:-}" ]]; then
    rm -rf "${_SLIPSTREAM_STAGING_DIR}"
  fi
}

main() {
  require_root
  load_env
  validate_env core
  acquire_lock "${SLIPSTREAM_LOCK_DIR:-/var/lock}/slipstream-update.lock"

  local runtime_dir="${SLIPSTREAM_ROOT}/runtime"
  mkdir -p "${runtime_dir}/backups" "${runtime_dir}/providers" "${runtime_dir}/ruleset"

  local staging_dir
  staging_dir="$(mktemp -d "${runtime_dir}/.staging.XXXXXX")"
  _SLIPSTREAM_STAGING_DIR="$staging_dir"
  trap _cleanup_staging EXIT

  mkdir -p "${staging_dir}/providers" "${staging_dir}/ruleset"
  # 若存在离线预置资产，优先作为底层兜底缓存，再叠加 runtime 现有缓存
  if [[ -d "${SLIPSTREAM_ROOT}/offline/providers" ]]; then
    cp -f "${SLIPSTREAM_ROOT}/offline/providers/"*.yaml "${staging_dir}/providers/" 2>/dev/null || true
  fi
  if [[ -d "${SLIPSTREAM_ROOT}/offline/ruleset" ]]; then
    cp -f "${SLIPSTREAM_ROOT}/offline/ruleset/"*.mrs "${staging_dir}/ruleset/" 2>/dev/null || true
  fi
  cp -f "${runtime_dir}/providers/"* "${staging_dir}/providers/" 2>/dev/null || true
  cp -f "${runtime_dir}/ruleset/"* "${staging_dir}/ruleset/" 2>/dev/null || true

  log_info "正在渲染 mihomo 配置模板..."
  load_active_subscriptions
  render_config "${staging_dir}/config.yaml"

  if [[ "$SKIP_FETCH" -eq 0 ]]; then
    log_info "正在同步订阅与规则集..."
    if ! fetch_all_assets "$staging_dir"; then
      if [[ "$INIT_MODE" -eq 0 ]]; then
        send_notify "error" "Slipstream 资产拉取失败" "订阅或规则集拉取失败，已中止本次更新，现网配置保持不变。"
      fi
      exit 1
    fi
  else
    log_info "已启用 --skip-fetch，使用现有本地缓存进行预检。"
  fi

  if ! verify_staging_assets "$staging_dir"; then
    if [[ "$INIT_MODE" -eq 0 ]]; then
      send_notify "error" "Slipstream 配置预检失败" "缺少必需的订阅或规则集缓存文件，现网配置保持不变。"
    fi
    exit 1
  fi

  log_info "正在执行 mihomo -t 静态配置预检..."
  local check_log
  if ! check_log="$(docker run --rm --network none \
    -v "${staging_dir}:/root/.config/mihomo" \
    "${MIHOMO_IMAGE}" -t -d /root/.config/mihomo -f /root/.config/mihomo/config.yaml 2>&1)"; then
    log_error "mihomo 配置预检未通过，已拦截本次变更，现网保持原样。"
    log_error "$check_log"
    if [[ "$INIT_MODE" -eq 0 ]]; then
      send_notify "error" "Slipstream 配置预检失败" "mihomo -t 校验报错，已保留原配置。详情: $(printf '%s' "$check_log" | tail -n 5)"
    fi
    exit 1
  fi
  log_info "mihomo 配置预检通过。"

  local assets_changed=0
  if dir_has_changes "${staging_dir}/providers" "${runtime_dir}/providers" || \
     dir_has_changes "${staging_dir}/ruleset" "${runtime_dir}/ruleset"; then
    assets_changed=1
  fi

  sync_dir_files "${staging_dir}/providers" "${runtime_dir}/providers"
  sync_dir_files "${staging_dir}/ruleset" "${runtime_dir}/ruleset"

  local live_config="${runtime_dir}/config.yaml"
  local config_changed=0
  if [[ ! -f "$live_config" ]]; then
    config_changed=1
  else
    local old_hash new_hash
    old_hash="$(file_sha256 "$live_config")"
    new_hash="$(file_sha256 "${staging_dir}/config.yaml")"
    if [[ "$old_hash" != "$new_hash" ]]; then
      config_changed=1
    fi
  fi

  if [[ "$config_changed" -eq 1 || "$INIT_MODE" -eq 1 || "$FORCE_RELOAD" -eq 1 ]]; then
    rotate_and_backup_config
    chmod 600 "${staging_dir}/config.yaml"
    mv -f "${staging_dir}/config.yaml" "$live_config"
    log_info "已原子更新 ${live_config}"
  fi

  if [[ "$INIT_MODE" -eq 1 ]]; then
    log_info "初始化配置完成（--init 模式跳过热重载）。"
    return 0
  fi

  if [[ "$config_changed" -eq 1 || "$FORCE_RELOAD" -eq 1 ]]; then
    log_info "检测到配置变更，正在执行 API 热重载..."
    if ! reload_core_config; then
      log_error "mihomo API 热重载失败！正在尝试从最新备份回滚..."
      local latest_bak
      latest_bak="$(latest_backup_file)"
      if [[ -n "$latest_bak" && -f "$latest_bak" ]]; then
        cp -f "$latest_bak" "$live_config"
        chmod 600 "$live_config"
        if reload_core_config; then
          log_warn "已从 ${latest_bak} 回滚并成功重载。"
          send_notify "critical" "Slipstream 热重载失败并已回滚" "新配置重载失败，已自动回滚至 ${latest_bak}。"
        else
          log_error "回滚后二次重载仍失败，请立即人工介入排查！"
          send_notify "critical" "Slipstream 热重载与回滚均失败" "请立即登录 VM 检查 mihomo 容器日志。"
        fi
      else
        send_notify "critical" "Slipstream 热重载失败且无可用备份" "请立即登录 VM 检查 mihomo 容器状态。"
      fi
      exit 1
    fi
    log_info "配置热重载成功。"
  else
    if [[ "$assets_changed" -eq 0 ]]; then
      log_info "config.yaml 与订阅/规则集均未发生变化，跳过热重载。"
    elif [[ -n "${SUB_FETCH_PROXY}" ]]; then
      log_info "检测到资产变更且配置了外部 SUB_FETCH_PROXY，通过 API 重载以加载本地最新缓存..."
      if ! reload_core_config; then
        log_error "API 重载加载最新资产失败。"
        send_notify "warning" "Slipstream 资产重载失败" "订阅/规则集已更新至磁盘，但触发 mihomo 重载失败，请检查容器状态。"
        exit 1
      fi
      log_info "最新订阅与规则集已重载生效。"
    else
      log_info "config.yaml 未发生变化，无感刷新订阅与规则集..."
      if ! refresh_providers_only; then
        log_warn "部分 provider 远端无感刷新失败，尝试通过 API 重载以应用已拉取的本地缓存..."
        if reload_core_config; then
          log_info "已通过 API 重载应用最新本地缓存。"
        else
          log_warn "API 兜底重载也未成功，请留意容器状态。"
        fi
      else
        log_info "订阅与规则集无感刷新完成。"
      fi
    fi
  fi
}

main "$@"
