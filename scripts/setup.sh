#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/lib/common.sh
source "${SCRIPT_DIR}/lib/common.sh"

NON_INTERACTIVE=0
DO_APPLY=0
DO_RELOAD=0
DO_OFFLINE=0
SHOW_SECRET=0

# 记录命令行显式传入的键值对（KEY=VALUE）
CLI_UPDATES=()

usage() {
  cat <<'EOF'
用法: setup.sh [选项]
  免 vim/nano，通过交互向导或命令行参数快速生成/修改 .env，并可选直接一键部署或热重载。

快捷选项:
  --ip <CIDR>             设置 VM_STATIC_IP（例如 192.168.1.2/24）
  --gateway <IP>          设置 VM_GATEWAY（例如 192.168.1.1）
  --dns <IP>              设置 VM_HOST_DNS（默认 223.5.5.5，严禁 127.0.0.1）
  --secret <STR>          设置 API_SECRET（不传且当前为默认值时自动生成随机强密钥）
  --sub <URL>             设置主机场订阅 SUB_URL_PRIMARY（留空可启动后在 Web 控制台填写）
  --backup-sub <URL>      设置备用机场订阅 SUB_URL_BACKUP
  --proxy <URL>           设置拉取代理 SUB_FETCH_PROXY
  --fetch-mode <MODE>     设置 SUB_FETCH_MODE（auto | direct | proxy）
  --admin-port <PORT>     设置管理控制台端口 ADMIN_PORT（默认 8081）
  --webui-port <PORT>     设置 metacubexd 面板端口 WEBUI_PORT（默认 8080）
  --notify <TYPE>         设置告警渠道 NOTIFY_TYPE（none | telegram | bark | webhook）
  --set KEY=VALUE         设置任意 .env 环境变量（可重复传入多次）
  -y, --yes               非交互模式：跳过提问，使用默认值/自动探测值/命令行参数
  --apply                 配置校验通过后立即执行 init-vm.sh --no-reboot 完成部署
  --offline               配合 --apply 使用，向 init-vm.sh 传递 --offline
  --reload                配置校验通过后立即执行 update.sh 热重载生效（适用于已部署后改配置）
  -h, --help              显示帮助信息

示例:
  1) 交互向导配置并一键启动:
     sudo ./scripts/setup.sh

  2) 一条命令完成配置并初始化（先启动，后到 Web 页面填机场订阅）:
     sudo ./scripts/setup.sh --ip 192.168.1.2/24 --gateway 192.168.1.1 --yes --apply

  3) 后续通过命令行更新机场订阅并热重载:
     sudo ./scripts/setup.sh --sub "https://example.com/sub" --yes --reload
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --ip)
      CLI_UPDATES+=("VM_STATIC_IP=${2:-}")
      NON_INTERACTIVE=1
      shift
      ;;
    --gateway)
      CLI_UPDATES+=("VM_GATEWAY=${2:-}")
      NON_INTERACTIVE=1
      shift
      ;;
    --dns)
      CLI_UPDATES+=("VM_HOST_DNS=${2:-}")
      NON_INTERACTIVE=1
      shift
      ;;
    --secret)
      CLI_UPDATES+=("API_SECRET=${2:-}")
      NON_INTERACTIVE=1
      shift
      ;;
    --sub)
      CLI_UPDATES+=("SUB_URL_PRIMARY=${2:-}")
      NON_INTERACTIVE=1
      shift
      ;;
    --backup-sub)
      CLI_UPDATES+=("SUB_URL_BACKUP=${2:-}")
      NON_INTERACTIVE=1
      shift
      ;;
    --proxy)
      CLI_UPDATES+=("SUB_FETCH_PROXY=${2:-}")
      NON_INTERACTIVE=1
      shift
      ;;
    --fetch-mode)
      CLI_UPDATES+=("SUB_FETCH_MODE=${2:-}")
      NON_INTERACTIVE=1
      shift
      ;;
    --admin-port)
      CLI_UPDATES+=("ADMIN_PORT=${2:-}")
      NON_INTERACTIVE=1
      shift
      ;;
    --webui-port)
      CLI_UPDATES+=("WEBUI_PORT=${2:-}")
      NON_INTERACTIVE=1
      shift
      ;;
    --notify)
      CLI_UPDATES+=("NOTIFY_TYPE=${2:-}")
      NON_INTERACTIVE=1
      shift
      ;;
    --set)
      if [[ "${2:-}" != *=* ]]; then
        log_error "--set 参数必须为 KEY=VALUE 格式: ${2:-<empty>}"
        exit 1
      fi
      CLI_UPDATES+=("${2}")
      NON_INTERACTIVE=1
      shift
      ;;
    -y|--yes)
      NON_INTERACTIVE=1
      ;;
    --apply)
      DO_APPLY=1
      ;;
    --offline)
      DO_OFFLINE=1
      ;;
    --reload)
      DO_RELOAD=1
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

generate_secret() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex 16
  else
    LC_ALL=C tr -dc 'a-zA-Z0-9' < /dev/urandom | head -c 32
  fi
}

detect_default_ip_cidr() {
  if command -v ip >/dev/null 2>&1; then
    local iface
    iface="$(ip -o -4 route show to default 2>/dev/null | awk '{print $5}' | head -n1 || true)"
    if [[ -n "$iface" ]]; then
      ip -o -4 addr show dev "$iface" scope global 2>/dev/null | awk '{print $4}' | head -n1 || true
      return 0
    fi
  fi
  echo ""
}

detect_default_gateway() {
  if command -v ip >/dev/null 2>&1; then
    ip -o -4 route show to default 2>/dev/null | awk '{print $3}' | head -n1 || true
    return 0
  fi
  echo ""
}

format_env_val() {
  local val="$1"
  if [[ -z "$val" ]]; then
    printf ''
    return 0
  fi
  if [[ "$val" =~ [\&\;\|\`\$\(\)\<\>\?\*\[\]\#[:space:]\"\'\\] ]]; then
    local escaped="${val//\'/\'\\\'\'}"
    printf "'%s'" "$escaped"
  else
    printf '%s' "$val"
  fi
}

set_env_kv() {
  local env_file="$1"
  local key="$2"
  local val="$3"
  local formatted
  formatted="$(format_env_val "$val")"
  local tmp_file="${env_file}.tmp.$$"
  local found=0
  local line

  : > "$tmp_file"
  while IFS= read -r line || [[ -n "$line" ]]; do
    line="${line%$'\r'}"
    if [[ "$line" == "${key}="* ]]; then
      printf '%s=%s\n' "$key" "$formatted" >> "$tmp_file"
      found=1
    else
      printf '%s\n' "$line" >> "$tmp_file"
    fi
  done < "$env_file"

  if [[ "$found" -eq 0 ]]; then
    printf '%s=%s\n' "$key" "$formatted" >> "$tmp_file"
  fi

  chmod 600 "$tmp_file"
  mv -f "$tmp_file" "$env_file"
}

prompt_value() {
  local label="$1"
  local current="$2"
  local answer=""
  printf '%s [%s]: ' "$label" "$current" >&2
  IFS= read -r answer || true
  if [[ -z "$answer" ]]; then
    printf '%s' "$current"
  else
    printf '%s' "$answer"
  fi
}

main() {
  local env_file="${SLIPSTREAM_ROOT}/.env"
  local example_file="${SLIPSTREAM_ROOT}/.env.example"

  if [[ ! -f "$env_file" ]]; then
    if [[ ! -f "$example_file" ]]; then
      log_error "未找到模板文件: ${example_file}"
      exit 1
    fi
    cp -f "$example_file" "$env_file"
    chmod 600 "$env_file"
    log_info "已从 .env.example 初始化 ${env_file}"
  fi

  load_env

  # 自动探测默认网络（仅当仍为示例值或为空时作为建议）
  local detected_ip detected_gw
  detected_ip="$(detect_default_ip_cidr)"
  detected_gw="$(detect_default_gateway)"

  if [[ -z "${API_SECRET:-}" || "${API_SECRET}" == change_me* ]]; then
    API_SECRET="$(generate_secret)"
    set_env_kv "$env_file" "API_SECRET" "$API_SECRET"
    SHOW_SECRET=1
    log_info "已自动生成高强度随机 API_SECRET。"
  fi

  # 应用命令行显式参数
  if [[ "${#CLI_UPDATES[@]}" -gt 0 ]]; then
    local pair k v
    for pair in "${CLI_UPDATES[@]}"; do
      k="${pair%%=*}"
      v="${pair#*=}"
      if [[ ! "$k" =~ ^[A-Z0-9_]+$ ]]; then
        log_error "非法环境变量名: ${k}"
        exit 1
      fi
      set_env_kv "$env_file" "$k" "$v"
      log_info "已设置 ${k}"
    done
  fi

  load_env

  if [[ "$NON_INTERACTIVE" -eq 0 ]]; then
    echo "" >&2
    echo "==========================================" >&2
    echo " Slipstream 快速配置向导（直接回车采用默认值）" >&2
    echo "==========================================" >&2

    local def_ip="${VM_STATIC_IP:-${detected_ip:-192.168.1.2/24}}"
    local def_gw="${VM_GATEWAY:-${detected_gw:-192.168.1.1}}"
    local def_dns="${VM_HOST_DNS:-223.5.5.5}"

    local new_ip new_gw new_dns new_sub new_backup new_admin_port new_webui_port
    new_ip="$(prompt_value "VM 静态 IP (CIDR，避开 DHCP 池)" "$def_ip")"
    new_gw="$(prompt_value "主路由网关 IP" "$def_gw")"
    new_dns="$(prompt_value "VM 宿主机 DNS (严禁 127.0.0.1)" "$def_dns")"
    new_sub="$(prompt_value "主机场订阅链接 (可留空，启动后在 Web 控制台填写)" "${SUB_URL_PRIMARY:-}")"
    new_backup="$(prompt_value "备用机场订阅链接 (可选，回车跳过)" "${SUB_URL_BACKUP:-}")"
    new_admin_port="$(prompt_value "Slipstream 管理控制台端口" "${ADMIN_PORT:-8081}")"
    new_webui_port="$(prompt_value "metacubexd 面板端口" "${WEBUI_PORT:-8080}")"

    set_env_kv "$env_file" "VM_STATIC_IP" "$new_ip"
    set_env_kv "$env_file" "VM_GATEWAY" "$new_gw"
    set_env_kv "$env_file" "VM_HOST_DNS" "$new_dns"
    set_env_kv "$env_file" "SUB_URL_PRIMARY" "$new_sub"
    set_env_kv "$env_file" "SUB_URL_BACKUP" "$new_backup"
    set_env_kv "$env_file" "ADMIN_PORT" "$new_admin_port"
    set_env_kv "$env_file" "WEBUI_PORT" "$new_webui_port"

    load_env
  fi

  validate_env vm
  chmod 600 "$env_file"

  local ip_only="${VM_STATIC_IP%/*}"
  echo "" >&2
  echo "==========================================" >&2
  echo " .env 配置校验通过！" >&2
  echo "  VM 静态 IP     : ${VM_STATIC_IP} (网关: ${VM_GATEWAY})" >&2
  echo "  管理控制台     : http://${ip_only}:${ADMIN_PORT}" >&2
  echo "  metacubexd 面板: http://${ip_only}:${WEBUI_PORT}" >&2
  if [[ "$SHOW_SECRET" -eq 1 ]]; then
    echo "  API_SECRET     : ${API_SECRET}  (请妥善保存，用于登录 Web 控制台)" >&2
  fi
  if [[ -z "${SUB_URL_PRIMARY}" ]]; then
    echo "  机场订阅       : 尚未填写（启动后可直接在管理控制台页面配置）" >&2
  else
    echo "  机场订阅       : 已配置" >&2
  fi
  echo "==========================================" >&2

  if [[ "$NON_INTERACTIVE" -eq 0 && "$DO_APPLY" -eq 0 && "$DO_RELOAD" -eq 0 ]]; then
    local run_now=""
    printf '是否立即执行 init-vm.sh --no-reboot 启动服务? [y/N]: ' >&2
    IFS= read -r run_now || true
    if [[ "$run_now" == "y" || "$run_now" == "Y" ]]; then
      DO_APPLY=1
    fi
  fi

  if [[ "$DO_APPLY" -eq 1 ]]; then
    local -a init_args=(--no-reboot)
    if [[ "$DO_OFFLINE" -eq 1 ]]; then
      init_args+=(--offline)
    fi
    exec "${SLIPSTREAM_ROOT}/scripts/init-vm.sh" "${init_args[@]}"
  fi

  if [[ "$DO_RELOAD" -eq 1 ]]; then
    exec "${SLIPSTREAM_ROOT}/scripts/update.sh"
  fi
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
