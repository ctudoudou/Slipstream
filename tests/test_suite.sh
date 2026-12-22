#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PASS_COUNT=0
FAIL_COUNT=0

TMP_BASE="$(mktemp -d)"
trap 'rm -rf "$TMP_BASE"' EXIT

pass() {
  PASS_COUNT=$((PASS_COUNT + 1))
  printf '  [PASS] %s\n' "$1"
}

fail() {
  FAIL_COUNT=$((FAIL_COUNT + 1))
  printf '  [FAIL] %s\n' "$1" >&2
}

assert_eq() {
  local expected="$1"
  local actual="$2"
  local label="$3"
  if [[ "$expected" == "$actual" ]]; then
    pass "$label"
  else
    fail "$label (expected='${expected}', actual='${actual}')"
  fi
}

assert_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if [[ "$haystack" == *"$needle"* ]]; then
    pass "$label"
  else
    fail "$label (missing '${needle}')"
  fi
}

assert_not_contains() {
  local haystack="$1"
  local needle="$2"
  local label="$3"
  if [[ "$haystack" != *"$needle"* ]]; then
    pass "$label"
  else
    fail "$label (unexpected '${needle}')"
  fi
}

setup_mock_workspace() {
  local ws="$1"
  mkdir -p "${ws}/config" "${ws}/scripts/lib" "${ws}/runtime/providers" "${ws}/runtime/ruleset" "${ws}/runtime/backups" "${ws}/locks" "${ws}/bin"
  cp -f "${REPO_ROOT}/config/config.template.yaml" "${ws}/config/"
  cp -f "${REPO_ROOT}/config/custom-rules.yaml" "${ws}/config/"
  cp -f "${REPO_ROOT}/docker-compose.yml" "${ws}/"
  cp -f "${REPO_ROOT}/scripts/"*.sh "${ws}/scripts/"
  cp -f "${REPO_ROOT}/scripts/lib/"*.sh "${ws}/scripts/lib/"

  cat > "${ws}/bin/flock" <<'EOF'
#!/usr/bin/env bash
exit 0
EOF
  chmod +x "${ws}/bin/flock"

  cat > "${ws}/runtime/providers/primary.yaml" <<'EOF'
proxies:
  - { name: "US-01", type: ss, server: 1.1.1.1, port: 443, cipher: aes-128-gcm, password: test }
EOF
  cp -f "${ws}/runtime/providers/primary.yaml" "${ws}/runtime/providers/backup.yaml"

  local f
  for f in private.mrs cn.mrs ai.mrs geolocation-not-cn.mrs private-ip.mrs cn-ip.mrs; do
    printf '0123456789abcdef0123456789abcdef' > "${ws}/runtime/ruleset/${f}"
  done

  cat > "${ws}/.env" <<'EOF'
VM_STATIC_IP=192.168.1.2/24
VM_GATEWAY=192.168.1.1
VM_HOST_DNS=223.5.5.5
MIHOMO_IMAGE=metacubex/mihomo:v1.19.34
METACUBEXD_IMAGE=ghcr.io/metacubex/metacubexd:latest
API_SECRET=test_strong_secret_123
MIXED_PORT=7890
API_PORT=9090
WEBUI_PORT=8080
SUB_URL_PRIMARY=https://example.com/sub/primary
SUB_URL_BACKUP=
IPV6_ENABLE=false
SUB_FETCH_MODE=auto
SUB_FETCH_PROXY=
RULESET_BASE=https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo
HEALTH_FAIL_THRESHOLD=2
HEALTH_RESTART_COOLDOWN=600
NOTIFY_TYPE=none
TG_BOT_TOKEN=
TG_CHAT_ID=
BARK_URL=
WEBHOOK_URL=
EOF
  chmod 600 "${ws}/.env"
}

echo "=== 1. Shell 语法检查 ==="
for s in "${REPO_ROOT}"/scripts/*.sh "${REPO_ROOT}"/scripts/lib/*.sh "${REPO_ROOT}"/tests/*.sh; do
  if bash -n "$s"; then
    pass "bash -n $(basename "$s")"
  else
    fail "bash -n $(basename "$s")"
  fi
done

echo "=== 2. common.sh 校验函数测试 ==="
(
  # shellcheck source=scripts/lib/common.sh
  source "${REPO_ROOT}/scripts/lib/common.sh"

  is_valid_ipv4 "192.168.1.2" && echo "OK1"
  ! is_valid_ipv4 "192.168.01.2" && echo "OK2"
  ! is_valid_ipv4 "256.1.1.1" && echo "OK3"
  is_valid_ipv4_cidr "192.168.1.2/24" && echo "OK4"
  ! is_valid_ipv4_cidr "192.168.1.2/33" && echo "OK5"
  is_valid_port "7890" && echo "OK6"
  ! is_valid_port "0" && echo "OK7"
  ! is_valid_port "70000" && echo "OK8"
) > "${TMP_BASE}/common_out.txt"
assert_eq "8" "$(grep -c '^OK' "${TMP_BASE}/common_out.txt")" "IPv4/CIDR/Port 边界校验全部通过"

test_validate_env_case() {
  local label="$1"
  local scope="$2"
  local expect_ok="$3"
  local overrides="$4"
  local ws="${TMP_BASE}/val_${PASS_COUNT}_${FAIL_COUNT}"
  setup_mock_workspace "$ws"
  printf '\n%s\n' "$overrides" >> "${ws}/.env"

  local rc=0
  (
    export SLIPSTREAM_ROOT="$ws"
    # shellcheck source=scripts/lib/common.sh
    source "${ws}/scripts/lib/common.sh"
    load_env
    validate_env "$scope"
  ) >/dev/null 2>&1 || rc=$?

  if [[ "$expect_ok" == "1" && "$rc" -eq 0 ]]; then
    pass "$label"
  elif [[ "$expect_ok" == "0" && "$rc" -ne 0 ]]; then
    pass "$label"
  else
    fail "$label (expect_ok=${expect_ok}, rc=${rc})"
  fi
}

test_validate_env_case "validate_env vm 合法配置通过" "vm" "1" ""
test_validate_env_case "validate_env 拒绝默认 change_me 密钥" "core" "0" "API_SECRET=change_me_abc"
test_validate_env_case "validate_env 拒绝含双引号的 API_SECRET" "core" "0" 'API_SECRET=bad"secret'
test_validate_env_case "validate_env 拒绝 VM_HOST_DNS=127.0.0.1" "vm" "0" "VM_HOST_DNS=127.0.0.1"
test_validate_env_case "validate_env 拒绝 proxy 模式未配置代理" "core" "0" "SUB_FETCH_MODE=proxy"
test_validate_env_case "validate_env 拒绝非法冷却时间" "core" "0" "HEALTH_RESTART_COOLDOWN=abc"
test_validate_env_case "validate_env 拒绝非法 DOCKER_APT_MIRROR" "vm" "0" "DOCKER_APT_MIRROR=not-a-url"

echo "=== 3. update.sh 渲染、预检与回滚测试 ==="
WS_UPD="${TMP_BASE}/ws_update"
setup_mock_workspace "$WS_UPD"

cat > "${WS_UPD}/config/custom-rules.yaml" <<'EOF'
# 注释行应被忽略

- DOMAIN-SUFFIX,nas.lan,DIRECT
- SRC-IP-CIDR,192.168.1.50/32,Proxy
EOF

cat > "${WS_UPD}/bin/docker" <<'EOF'
#!/usr/bin/env bash
if [[ "${MOCK_DOCKER_FAIL:-0}" == "1" ]]; then
  echo "mock mihomo -t error: invalid yaml" >&2
  exit 1
fi
exit 0
EOF
chmod +x "${WS_UPD}/bin/docker"

cat > "${WS_UPD}/bin/curl" <<'EOF'
#!/usr/bin/env bash
log_file="${MOCK_CURL_LOG:-/dev/null}"
printf '%s\n' "$*" >> "$log_file"
if [[ "${MOCK_CURL_SEQUENCE:-}" != "" ]]; then
  seq_file="${MOCK_CURL_SEQUENCE}"
  code="$(head -n1 "$seq_file" 2>/dev/null || echo "204")"
  tail -n +2 "$seq_file" > "${seq_file}.next" 2>/dev/null || true
  mv -f "${seq_file}.next" "$seq_file"
  printf '%s' "$code"
  exit 0
fi
printf '204'
EOF
chmod +x "${WS_UPD}/bin/curl"

# 3.1 单订阅 --init --skip-fetch
PATH="${WS_UPD}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_UPD" \
  SLIPSTREAM_SKIP_ROOT_CHECK=1 \
  SLIPSTREAM_LOCK_DIR="${WS_UPD}/locks" \
  bash "${WS_UPD}/scripts/update.sh" --init --skip-fetch >/dev/null 2>&1

cfg_single="$(cat "${WS_UPD}/runtime/config.yaml")"
assert_contains "$cfg_single" 'secret: "test_strong_secret_123"' "单订阅渲染替换 API_SECRET"
assert_contains "$cfg_single" '  - DOMAIN-SUFFIX,nas.lan,DIRECT' "自定义规则正确缩进注入"
assert_contains "$cfg_single" 'proxies: [Auto-Primary, Manual, DIRECT]' "单订阅 Proxy 组不含 Auto-Backup"
assert_not_contains "$cfg_single" 'Auto-Backup' "单订阅不包含 Auto-Backup 组"
assert_not_contains "$cfg_single" '__CUSTOM_RULES_ANCHOR__' "锚点占位符已清理"

# 3.2 无变更重复运行跳过热重载
: > "${WS_UPD}/curl.log"
PATH="${WS_UPD}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_UPD" \
  SLIPSTREAM_SKIP_ROOT_CHECK=1 \
  SLIPSTREAM_LOCK_DIR="${WS_UPD}/locks" \
  MOCK_CURL_LOG="${WS_UPD}/curl.log" \
  bash "${WS_UPD}/scripts/update.sh" --skip-fetch >/dev/null 2>&1
assert_eq "0" "$(wc -l < "${WS_UPD}/curl.log" | tr -d ' ')" "配置与资产未变化时跳过 API 重载"

# 3.3 双订阅更新 + 备份生成 + API 热重载
printf '\nSUB_URL_BACKUP=https://example.com/sub/backup\n' >> "${WS_UPD}/.env"
: > "${WS_UPD}/curl.log"
PATH="${WS_UPD}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_UPD" \
  SLIPSTREAM_SKIP_ROOT_CHECK=1 \
  SLIPSTREAM_LOCK_DIR="${WS_UPD}/locks" \
  MOCK_CURL_LOG="${WS_UPD}/curl.log" \
  bash "${WS_UPD}/scripts/update.sh" --skip-fetch >/dev/null 2>&1

cfg_dual="$(cat "${WS_UPD}/runtime/config.yaml")"
assert_contains "$cfg_dual" 'url: "https://example.com/sub/backup"' "双订阅注入 backup provider"
assert_contains "$cfg_dual" 'name: Auto-Backup' "双订阅注入 Auto-Backup 策略组"
assert_contains "$cfg_dual" 'proxies: [Auto-Primary, Auto-Backup, Manual, DIRECT]' "双订阅 Proxy 组包含 Auto-Backup"
assert_eq "1" "$(ls -1 "${WS_UPD}/runtime/backups"/config.*.yaml | wc -l | tr -d ' ')" "配置变更自动生成历史备份"
assert_contains "$(cat "${WS_UPD}/curl.log")" '/configs?force=true' "配置变更触发 API 热重载"

# 3.4 预检失败拦截，现网配置不被破坏
before_hash="$(shasum -a 256 "${WS_UPD}/runtime/config.yaml" | awk '{print $1}')"
printf '\nMIXED_PORT=7899\n' >> "${WS_UPD}/.env"
rc=0
PATH="${WS_UPD}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_UPD" \
  SLIPSTREAM_SKIP_ROOT_CHECK=1 \
  SLIPSTREAM_LOCK_DIR="${WS_UPD}/locks" \
  MOCK_DOCKER_FAIL=1 \
  bash "${WS_UPD}/scripts/update.sh" --skip-fetch >/dev/null 2>&1 || rc=$?
after_hash="$(shasum -a 256 "${WS_UPD}/runtime/config.yaml" | awk '{print $1}')"
assert_eq "1" "$rc" "mihomo -t 预检失败返回非零退出码"
assert_eq "$before_hash" "$after_hash" "预检失败后现网 config.yaml 保持原样"

# 3.5 热重载失败自动回滚
printf '500\n204\n' > "${WS_UPD}/curl_seq.txt"
rc=0
PATH="${WS_UPD}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_UPD" \
  SLIPSTREAM_SKIP_ROOT_CHECK=1 \
  SLIPSTREAM_LOCK_DIR="${WS_UPD}/locks" \
  MOCK_CURL_SEQUENCE="${WS_UPD}/curl_seq.txt" \
  bash "${WS_UPD}/scripts/update.sh" --skip-fetch >/dev/null 2>&1 || rc=$?
rollback_hash="$(shasum -a 256 "${WS_UPD}/runtime/config.yaml" | awk '{print $1}')"
assert_eq "1" "$rc" "热重载失败后脚本返回非零退出码"
assert_eq "$before_hash" "$rollback_hash" "热重载失败自动回滚恢复原配置"

echo "=== 4. rollback.sh 测试 ==="
list_out="$(SLIPSTREAM_ROOT="$WS_UPD" bash "${WS_UPD}/scripts/rollback.sh" --list)"
assert_contains "$list_out" '[1] config.' "rollback.sh --list 列出历史备份"

PATH="${WS_UPD}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_UPD" \
  SLIPSTREAM_SKIP_ROOT_CHECK=1 \
  SLIPSTREAM_LOCK_DIR="${WS_UPD}/locks" \
  bash "${WS_UPD}/scripts/rollback.sh" --dry-run 1 >/dev/null 2>&1
pass "rollback.sh --dry-run 预检通过"

PATH="${WS_UPD}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_UPD" \
  SLIPSTREAM_SKIP_ROOT_CHECK=1 \
  SLIPSTREAM_LOCK_DIR="${WS_UPD}/locks" \
  bash "${WS_UPD}/scripts/rollback.sh" 1 >/dev/null 2>&1
pre_rb_count="$(ls -1 "${WS_UPD}/runtime/backups"/config.pre-rollback.*.yaml 2>/dev/null | wc -l | tr -d ' ')"
assert_eq "1" "$pre_rb_count" "rollback.sh 回滚前自动保留 pre-rollback 快照"

echo "=== 5. healthcheck.sh 状态机与重启冷却测试 ==="
WS_HC="${TMP_BASE}/ws_health"
setup_mock_workspace "$WS_HC"
printf '\nSUB_URL_BACKUP=https://example.com/sub/backup\n' >> "${WS_HC}/.env"

cat > "${WS_HC}/bin/docker" <<'EOF'
#!/usr/bin/env bash
if [[ "$1" == "inspect" ]]; then
  echo "${MOCK_CORE_RUNNING:-true}"
  exit 0
fi
if [[ "$1" == "compose" ]]; then
  echo "restart" >> "${MOCK_RESTART_LOG}"
  exit 0
fi
exit 0
EOF
chmod +x "${WS_HC}/bin/docker"

cat > "${WS_HC}/bin/dig" <<'EOF'
#!/usr/bin/env bash
echo "${MOCK_DIG_OUT:-14.215.177.38}"
EOF
chmod +x "${WS_HC}/bin/dig"

cat > "${WS_HC}/bin/curl" <<'EOF'
#!/usr/bin/env bash
args="$*"
if [[ "$args" == *"generate_204"* ]]; then
  printf '%s' "${MOCK_PROXY_HTTP:-204}"
  exit 0
fi
if [[ "$args" == *"/proxies/Proxy"* && "$args" != *"-X PUT"* ]]; then
  printf '{"now":"Auto-Primary"}'
  exit 0
fi
if [[ "$args" == *"-X PUT"* ]]; then
  printf '%s\n' "$args" >> "${MOCK_API_PUT_LOG:-/dev/null}"
  printf '204'
  exit 0
fi
printf '204'
EOF
chmod +x "${WS_HC}/bin/curl"

HC_STATE="${WS_HC}/health_state"
RESTART_LOG="${WS_HC}/restarts.log"
API_PUT_LOG="${WS_HC}/api_put.log"
: > "$RESTART_LOG"
: > "$API_PUT_LOG"

# 5.1 正常巡检
PATH="${WS_HC}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_HC" \
  SLIPSTREAM_SKIP_ROOT_CHECK=1 \
  SLIPSTREAM_LOCK_DIR="${WS_HC}/locks" \
  SLIPSTREAM_STATE_FILE="$HC_STATE" \
  MOCK_RESTART_LOG="$RESTART_LOG" \
  bash "${WS_HC}/scripts/healthcheck.sh" >/dev/null 2>&1
pass "healthcheck.sh 正常巡检返回 0"

# 5.2 DNS 连续失败 3 次：第 1 次不重启，第 2 次重启，第 3 次冷却跳过
for i in 1 2 3; do
  rc=0
  PATH="${WS_HC}/bin:${PATH}" \
    SLIPSTREAM_ROOT="$WS_HC" \
    SLIPSTREAM_SKIP_ROOT_CHECK=1 \
    SLIPSTREAM_LOCK_DIR="${WS_HC}/locks" \
    SLIPSTREAM_STATE_FILE="$HC_STATE" \
    MOCK_DIG_OUT="198.18.0.5" \
    MOCK_RESTART_LOG="$RESTART_LOG" \
    bash "${WS_HC}/scripts/healthcheck.sh" >/dev/null 2>&1 || rc=$?
  assert_eq "1" "$rc" "DNS 故障第 ${i} 次返回退出码 1"
done
assert_eq "1" "$(wc -l < "$RESTART_LOG" | tr -d ' ')" "DNS 连续失败 3 次仅重启 1 次（冷却退避生效）"

# 5.3 DNS 恢复 + 代理连续失败 2 次触发主备切换
for i in 1 2; do
  rc=0
  PATH="${WS_HC}/bin:${PATH}" \
    SLIPSTREAM_ROOT="$WS_HC" \
    SLIPSTREAM_SKIP_ROOT_CHECK=1 \
    SLIPSTREAM_LOCK_DIR="${WS_HC}/locks" \
    SLIPSTREAM_STATE_FILE="$HC_STATE" \
    MOCK_DIG_OUT="14.215.177.38" \
    MOCK_PROXY_HTTP="000" \
    MOCK_RESTART_LOG="$RESTART_LOG" \
    MOCK_API_PUT_LOG="$API_PUT_LOG" \
    bash "${WS_HC}/scripts/healthcheck.sh" >/dev/null 2>&1 || rc=$?
  assert_eq "1" "$rc" "代理故障第 ${i} 次返回退出码 1"
done
assert_contains "$(cat "$API_PUT_LOG")" '{"name":"Auto-Backup"}' "代理达到故障阈值自动切换至 Auto-Backup"

# 5.4 代理恢复后状态清零
PATH="${WS_HC}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_HC" \
  SLIPSTREAM_SKIP_ROOT_CHECK=1 \
  SLIPSTREAM_LOCK_DIR="${WS_HC}/locks" \
  SLIPSTREAM_STATE_FILE="$HC_STATE" \
  MOCK_DIG_OUT="14.215.177.38" \
  MOCK_PROXY_HTTP="204" \
  MOCK_RESTART_LOG="$RESTART_LOG" \
  bash "${WS_HC}/scripts/healthcheck.sh" >/dev/null 2>&1
assert_contains "$(cat "$HC_STATE")" 'PROXY_FAIL_COUNT=0' "代理恢复后失败计数清零"
assert_contains "$(cat "$HC_STATE")" 'DNS_LAST_RESTART_TS=0' "DNS 恢复后重启冷却时间戳清零"

echo "=== 6. notify.sh 与 status.sh 测试 ==="
WS_NT="${TMP_BASE}/ws_notify"
setup_mock_workspace "$WS_NT"
cat >> "${WS_NT}/.env" <<'EOF'
NOTIFY_TYPE=webhook
WEBHOOK_URL=https://open.feishu.cn/open-apis/bot/v2/hook/test
EOF
cat > "${WS_NT}/bin/curl" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${MOCK_NOTIFY_LOG:-/dev/null}"
if [[ "$*" == *"/version"* ]]; then
  printf '{"version":"v1.19.34"}'
elif [[ "$*" == *"/proxies/Proxy"* ]]; then
  printf '{"now":"Auto-Primary"}'
fi
EOF
chmod +x "${WS_NT}/bin/curl"

cat > "${WS_NT}/bin/docker" <<'EOF'
#!/usr/bin/env bash
echo "running"
EOF
chmod +x "${WS_NT}/bin/docker"

NOTIFY_LOG="${WS_NT}/notify.log"
: > "$NOTIFY_LOG"
PATH="${WS_NT}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_NT" \
  MOCK_NOTIFY_LOG="$NOTIFY_LOG" \
  bash "${WS_NT}/scripts/lib/notify.sh" "warning" "测试标题" "测试正文" >/dev/null 2>&1
assert_contains "$(cat "$NOTIFY_LOG")" '"msg_type":"text"' "notify.sh 自动适配飞书 Webhook JSON 格式"

status_out="$(PATH="${WS_NT}/bin:${PATH}" SLIPSTREAM_ROOT="$WS_NT" SLIPSTREAM_STATE_FILE="$HC_STATE" bash "${WS_NT}/scripts/status.sh" --no-probe)"
assert_contains "$status_out" 'mihomo 版本 : v1.19.34' "status.sh 展示内核版本"
assert_contains "$status_out" 'Proxy        -> Auto-Primary' "status.sh 展示当前策略选路"

echo "=== 7. pack-release.sh 与离线 zip 导入测试 ==="
WS_PACK="${TMP_BASE}/ws_pack"
setup_mock_workspace "$WS_PACK"
cp -f "${REPO_ROOT}/.env.example" "${WS_PACK}/"
cp -f "${REPO_ROOT}/.gitignore" "${WS_PACK}/"
cp -f "${REPO_ROOT}/README.md" "${WS_PACK}/"
cp -f "${REPO_ROOT}/VERSION" "${WS_PACK}/"
mkdir -p "${WS_PACK}/systemd" "${WS_PACK}/tests" "${WS_PACK}/webui"
cp -f "${REPO_ROOT}/systemd/"* "${WS_PACK}/systemd/"
cp -f "${REPO_ROOT}/webui/server.py" "${WS_PACK}/webui/"
cp -f "${REPO_ROOT}/webui/db.py" "${WS_PACK}/webui/"
cp -f "${REPO_ROOT}/webui/index.html" "${WS_PACK}/webui/"
cp -R "${REPO_ROOT}/webui/dist" "${WS_PACK}/webui/dist"

cat > "${WS_PACK}/bin/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${MOCK_PACK_DOCKER_LOG:-/dev/null}"
if [[ "$1" == "save" ]]; then
  printf 'fake-docker-tar-stream-payload'
  exit 0
fi
exit 0
EOF
chmod +x "${WS_PACK}/bin/docker"

cat > "${WS_PACK}/bin/curl" <<'EOF'
#!/usr/bin/env bash
out=""
while [[ $# -gt 0 ]]; do
  if [[ "$1" == "-o" ]]; then
    out="$2"
    shift 2
  else
    shift
  fi
done
if [[ -n "$out" ]]; then
  printf '0123456789abcdef0123456789abcdef' > "$out"
fi
exit 0
EOF
chmod +x "${WS_PACK}/bin/curl"

PACK_DOCKER_LOG="${WS_PACK}/pack_docker.log"
: > "$PACK_DOCKER_LOG"
OUT_ZIP="${TMP_BASE}/slipstream-offline-test.zip"

PATH="${WS_PACK}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_PACK" \
  MOCK_PACK_DOCKER_LOG="$PACK_DOCKER_LOG" \
  bash "${WS_PACK}/scripts/pack-release.sh" \
    --platform linux/amd64 \
    --primary-sub "${WS_PACK}/runtime/providers/primary.yaml" \
    -o "$OUT_ZIP" >/dev/null 2>&1

assert_eq "1" "$( [[ -s "$OUT_ZIP" ]] && echo 1 || echo 0 )" "pack-release.sh 成功生成离线 zip 包"
assert_contains "$(cat "$PACK_DOCKER_LOG")" "pull --platform linux/amd64 metacubex/mihomo:v1.19.34" "pack-release.sh 按指定架构拉取 mihomo 镜像"
assert_contains "$(cat "$PACK_DOCKER_LOG")" "save metacubex/mihomo:v1.19.34" "pack-release.sh 导出离线镜像包"

UNZIP_DIR="${TMP_BASE}/unzipped"
mkdir -p "$UNZIP_DIR"
unzip -q "$OUT_ZIP" -d "$UNZIP_DIR"
BUNDLE_DIR="${UNZIP_DIR}/slipstream"

assert_eq "1" "$( [[ -s "${BUNDLE_DIR}/offline/images/slipstream-images.tar.gz" ]] && echo 1 || echo 0 )" "zip 内包含离线镜像压缩包"
assert_eq "1" "$( [[ -s "${BUNDLE_DIR}/offline/ruleset/cn.mrs" ]] && echo 1 || echo 0 )" "zip 内包含预下载 .mrs 规则集"
assert_eq "1" "$( [[ -s "${BUNDLE_DIR}/offline/providers/primary.yaml" ]] && echo 1 || echo 0 )" "zip 内包含预置主订阅"
assert_eq "0" "$( [[ -e "${BUNDLE_DIR}/.env" ]] && echo 1 || echo 0 )" "zip 未泄露本地 .env 敏感文件"

# 测试 init-vm.sh 的 import_offline_bundle 逻辑
LOAD_DOCKER_LOG="${TMP_BASE}/load_docker.log"
: > "$LOAD_DOCKER_LOG"
mkdir -p "${BUNDLE_DIR}/runtime/providers" "${BUNDLE_DIR}/runtime/ruleset" "${BUNDLE_DIR}/runtime/backups"
(
  export PATH="${WS_PACK}/bin:${PATH}"
  export SLIPSTREAM_ROOT="$BUNDLE_DIR"
  export MOCK_PACK_DOCKER_LOG="$LOAD_DOCKER_LOG"
  # shellcheck source=scripts/init-vm.sh
  source "${BUNDLE_DIR}/scripts/init-vm.sh"
  import_offline_bundle
) >/dev/null 2>&1

assert_contains "$(cat "$LOAD_DOCKER_LOG")" "load -i ${BUNDLE_DIR}/offline/images/slipstream-images.tar.gz" "init-vm.sh 自动 docker load 离线镜像"
assert_eq "1" "$( [[ -s "${BUNDLE_DIR}/runtime/ruleset/cn.mrs" ]] && echo 1 || echo 0 )" "init-vm.sh 自动预置离线规则集到 runtime"
assert_eq "1" "$( [[ -s "${BUNDLE_DIR}/runtime/providers/primary.yaml" ]] && echo 1 || echo 0 )" "init-vm.sh 自动预置离线主订阅到 runtime"
assert_eq "1" "$( [[ -s "${BUNDLE_DIR}/webui/server.py" ]] && echo 1 || echo 0 )" "zip 内包含 Web 管理控制台"
assert_eq "1" "$( [[ -s "${BUNDLE_DIR}/webui/db.py" ]] && echo 1 || echo 0 )" "zip 内包含 SQLite 存储模块"
assert_eq "1" "$( [[ -s "${BUNDLE_DIR}/webui/dist/index.html" ]] && echo 1 || echo 0 )" "zip 内包含 Ant Design 构建产物"

echo "=== 8. 无订阅待配置模式、setup.sh、check-update.sh 与 Web 控制台测试 ==="
WS_SETUP="${TMP_BASE}/ws_setup"
mkdir -p "${WS_SETUP}/config" "${WS_SETUP}/scripts/lib" "${WS_SETUP}/runtime/ruleset" "${WS_SETUP}/runtime/providers" "${WS_SETUP}/runtime/backups" "${WS_SETUP}/locks" "${WS_SETUP}/bin"
cp -f "${REPO_ROOT}/.env.example" "${WS_SETUP}/"
cp -f "${REPO_ROOT}/VERSION" "${WS_SETUP}/"
cp -f "${REPO_ROOT}/config/"* "${WS_SETUP}/config/"
cp -f "${REPO_ROOT}/scripts/"*.sh "${WS_SETUP}/scripts/"
cp -f "${REPO_ROOT}/scripts/lib/"*.sh "${WS_SETUP}/scripts/lib/"
cp -f "${WS_UPD}/bin/flock" "${WS_SETUP}/bin/"
cp -f "${WS_UPD}/bin/docker" "${WS_SETUP}/bin/"
for f in private.mrs cn.mrs ai.mrs geolocation-not-cn.mrs private-ip.mrs cn-ip.mrs; do
  printf '0123456789abcdef0123456789abcdef' > "${WS_SETUP}/runtime/ruleset/${f}"
done

# 8.1 setup.sh 免 vim 创建 .env 并自动生成随机密钥（不填订阅）
SLIPSTREAM_ROOT="$WS_SETUP" bash "${WS_SETUP}/scripts/setup.sh" \
  --ip 192.168.50.2/24 \
  --gateway 192.168.50.1 \
  --set ADMIN_PORT=8088 \
  --yes >/dev/null 2>&1

env_created="$(cat "${WS_SETUP}/.env")"
assert_contains "$env_created" 'VM_STATIC_IP=192.168.50.2/24' "setup.sh 写入静态 IP"
assert_contains "$env_created" 'ADMIN_PORT=8088' "setup.sh 支持 --set 任意键值"
assert_not_contains "$env_created" 'API_SECRET=change_me' "setup.sh 自动替换默认 API_SECRET"

# 8.2 无订阅待配置直连模式渲染 config.yaml
PATH="${WS_SETUP}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_SETUP" \
  SLIPSTREAM_SKIP_ROOT_CHECK=1 \
  SLIPSTREAM_LOCK_DIR="${WS_SETUP}/locks" \
  bash "${WS_SETUP}/scripts/update.sh" --init --skip-fetch >/dev/null 2>&1

standby_cfg="$(cat "${WS_SETUP}/runtime/config.yaml")"
assert_contains "$standby_cfg" 'proxies: [DIRECT]' "无订阅待配置模式渲染直连 Proxy 组"
assert_not_contains "$standby_cfg" 'proxy-providers:' "无订阅待配置模式不包含 proxy-providers"

# 8.3 check-update.sh 检查新版本与状态落盘
cat > "${WS_SETUP}/bin/curl" <<'EOF'
#!/usr/bin/env bash
if [[ "$*" == *"MetaCubeX/mihomo"* ]]; then
  printf '{"tag_name":"v9.9.9","html_url":"https://github.com/MetaCubeX/mihomo/releases/tag/v9.9.9"}'
else
  printf '{"tag_name":"v9.9.9","html_url":"https://github.com/ctudoudou/Slipstream/releases/tag/v9.9.9"}'
fi
EOF
chmod +x "${WS_SETUP}/bin/curl"

UPD_STATE="${WS_SETUP}/update_status.json"
upd_out="$(PATH="${WS_SETUP}/bin:${PATH}" SLIPSTREAM_ROOT="$WS_SETUP" SLIPSTREAM_UPDATE_STATE_FILE="$UPD_STATE" bash "${WS_SETUP}/scripts/check-update.sh" --no-notify)"
assert_contains "$upd_out" '最新 v9.9.9 | 有更新=true' "check-update.sh 识别 Slipstream 新版本"
assert_contains "$upd_out" 'mihomo 内核' "check-update.sh 识别 mihomo 新版本"
assert_eq "true" "$(jq -r '.slipstream_has_update' "$UPD_STATE")" "check-update.sh 持久化更新状态 JSON"

# 8.4 webui/server.py 语法与核心配置读写校验测试
if command -v python3 >/dev/null 2>&1; then
  python3 -m py_compile "${REPO_ROOT}/webui/db.py" "${REPO_ROOT}/webui/server.py"
  pass "python3 -m py_compile webui/db.py & webui/server.py"

  SLIPSTREAM_ROOT="$WS_SETUP" python3 - <<PYEOF
import os, sys
sys.path.insert(0, "${REPO_ROOT}/webui")
import server

# 测试 SQLite 初始化、配置持久化、规则持久化与测试/审计记录
db = server.get_db()
assert os.path.isfile(os.path.join("${WS_SETUP}", "runtime", "slipstream.db")), "sqlite db created"
db.set_settings({"SUB_URL_PRIMARY": "https://airport.example/sub?token=abc&flag=clash&sub=3"})
assert db.get_settings()["SUB_URL_PRIMARY"] == "https://airport.example/sub?token=abc&flag=clash&sub=3"
db.set_custom_rules("- DOMAIN-SUFFIX,nas.lan,DIRECT\n")
assert "nas.lan" in db.get_custom_rules()
db.record_subscription_test("https://airport.example/sub", {"ok": True, "via": "direct", "http_code": "200", "elapsed_ms": 120, "node_count": 5, "node_types": {"ss": 5}})
assert len(db.list_subscription_tests()) == 1 and db.list_subscription_tests()[0]["node_count"] == 5
db.record_audit_log("save_config", True, 50, "ok")
assert len(db.list_audit_logs()) == 1

errs_bad = server.validate_config_payload({"SUB_URL_PRIMARY": "ftp://bad", "SUB_FETCH_MODE": "auto", "IPV6_ENABLE": "false", "NOTIFY_TYPE": "none"})
assert len(errs_bad) > 0, "should reject non-http sub url"

errs_ok = server.validate_config_payload({"SUB_URL_PRIMARY": "https://airport.example/sub", "SUB_FETCH_MODE": "auto", "IPV6_ENABLE": "false", "NOTIFY_TYPE": "none"})
assert len(errs_ok) == 0, f"unexpected errors: {errs_ok}"

server.write_env_updates({"SUB_URL_PRIMARY": "https://airport.example/sub?token=abc&flag=clash&sub=3"})
reloaded = server.read_env_dict()
assert reloaded["SUB_URL_PRIMARY"] == "https://airport.example/sub?token=abc&flag=clash&sub=3", "env update with & persisted"
expected_ver = open("${REPO_ROOT}/VERSION", encoding="utf-8").read().strip()
assert server.read_version() == expected_ver, f"version mismatch: {server.read_version()} != {expected_ver}"

# 测试订阅内容解析（flow + block 两种 YAML 格式 & HTML 拦截）
sub_yaml = """
proxies:
  - { name: "HK-01", type: ss, server: 1.1.1.1, port: 443 }
  - name: "US-02"
    type: trojan
    server: 2.2.2.2
    port: 443
"""
parsed = server.parse_subscription_content(sub_yaml)
assert parsed["is_valid"] is True and parsed["node_count"] == 2, f"unexpected parsed: {parsed}"
assert parsed["node_types"]["ss"] == 1 and parsed["node_types"]["trojan"] == 1
assert server.parse_subscription_content("<html>blocked</html>")["is_valid"] is False

# 测试 Subscription-Userinfo 响应头解析
ui = server.parse_userinfo_header("HTTP/1.1 200 OK\r\nSubscription-Userinfo: upload=100; download=200; total=1000; expire=1800000000\r\n")
assert ui["upload"] == 100 and ui["total"] == 1000

# 测试规则体检与一键修复（缺前缀、全角逗号、小写类型/策略、IP 缺掩码与 no-resolve、重复规则）
dirty_rules = """
domain-suffix，nas.lan，direct
- DOMAIN-SUFFIX,nas.lan,DIRECT
- ip-cidr,192.168.1.10,direct
"""
res_fix = server.validate_and_fix_rules(dirty_rules)
assert res_fix["valid"] is True and res_fix["issue_count"] >= 4, f"unexpected fix: {res_fix}"
assert "- DOMAIN-SUFFIX,nas.lan,DIRECT" in res_fix["fixed_raw"]
assert "- IP-CIDR,192.168.1.10/32,DIRECT,no-resolve" in res_fix["fixed_raw"]
assert len(res_fix["parsed_rules"]) == 2, "duplicate rule should be deduplicated"

# 测试简易规则匹配预览（自定义最高优先级 vs 内置 AI/CN/私网/兜底）
m1 = server.preview_rule_match("app.nas.lan", res_fix["fixed_raw"])
assert m1["source"] == "custom" and m1["policy"] == "DIRECT"
m2 = server.preview_rule_match("https://claude.ai/chat", res_fix["fixed_raw"])
assert m2["source"] == "builtin" and m2["policy"] == "AI"
m3 = server.preview_rule_match("192.168.1.10", res_fix["fixed_raw"])
assert m3["source"] == "custom" and m3["policy"] == "DIRECT"
m4 = server.preview_rule_match("example.org", res_fix["fixed_raw"])
assert m4["source"] == "builtin" and m4["policy"] == "Proxy"

# 测试多机场 SQLite CRUD 与 subscriptions.json 导出
s1 = db.create_subscription("主力机场", "https://a.example/sub?token=1&flag=clash", enabled=True, priority=10)
s2 = db.create_subscription("日本专线", "https://b.example/sub?token=2&flag=clash", enabled=True, priority=20)
s3 = db.create_subscription("停用机场", "https://c.example/sub?token=3", enabled=False, priority=30)
exported = server.sync_subscriptions_export(db, sync_env=True)
assert len(exported) == 3
assert db.get_subscription(s1["id"])["name"] == "主力机场"
db.update_subscription_test_result(s1["id"], {"ok": True, "elapsed_ms": 230, "node_count": 42})
assert db.get_subscription(s1["id"])["last_node_count"] == 42

# 测试代理记录采集、活跃/已结束状态迁移、按来源设备/策略/关键词筛选与清空
db.sync_connections([
    {
        "id": "conn-1",
        "metadata": {"sourceIP": "192.168.8.50", "host": "github.com", "destinationIP": "140.82.114.4", "destinationPort": "443", "network": "tcp", "type": "TUN"},
        "upload": 100, "download": 2048, "start": "2026-12-09T00:05:00Z",
        "chains": ["HK-01", "Auto-主力机场", "Proxy"], "rule": "RuleSet", "rulePayload": "geolocation-not-cn"
    },
    {
        "id": "conn-2",
        "metadata": {"sourceIP": "192.168.8.60", "host": "qq.com", "destinationIP": "14.215.177.38", "destinationPort": "443", "network": "tcp", "type": "TUN"},
        "upload": 50, "download": 512, "start": "2026-12-09T00:05:01Z",
        "chains": ["DIRECT"], "rule": "RuleSet", "rulePayload": "cn"
    }
])
pr_all = db.list_proxy_records()
assert pr_all["stats"]["total"] == 2 and pr_all["stats"]["active_count"] == 2
assert len(pr_all["sources"]) == 2
pr_filtered = db.list_proxy_records(source_ip="192.168.8.50", policy="Proxy", query="github")
assert len(pr_filtered["records"]) == 1 and pr_filtered["records"][0]["rule_payload"] == "geolocation-not-cn"
# 模拟 conn-2 关闭，仅剩 conn-1 活跃
db.sync_connections([
    {
        "id": "conn-1",
        "metadata": {"sourceIP": "192.168.8.50", "host": "github.com", "destinationIP": "140.82.114.4", "destinationPort": "443", "network": "tcp", "type": "TUN"},
        "upload": 200, "download": 4096, "start": "2026-12-09T00:05:00Z",
        "chains": ["HK-01", "Auto-主力机场", "Proxy"], "rule": "RuleSet", "rulePayload": "geolocation-not-cn"
    }
])
pr_active = db.list_proxy_records(active_only=True)
assert len(pr_active["records"]) == 1 and pr_active["records"][0]["download"] == 4096

# 测试流量分析聚合（服务商归因、Top 网站、设备与节点统计）
analytics = db.get_traffic_analytics(hours=24)
assert analytics["summary"]["connection_count"] == 2
prov_names = [p["name"] for p in analytics["providers"]]
assert "GitHub" in prov_names and "腾讯 / 微信" in prov_names, f"unexpected providers: {prov_names}"
assert len(analytics["sites"]) == 2 and len(analytics["devices"]) == 2

# 测试节点画像智能解析（家宽/专线/倍率/英文公告节点）与 SQLite 持久化
attr_res = server.infer_node_attributes("🇺🇸 美国-双ISP静态住宅-IPLC 2x")
assert attr_res["region"] == "🇺🇸 美国" and attr_res["ip_type"] == "residential" and attr_res["line_type"] == "iplc" and attr_res["multiplier"] == 2.0
assert server.infer_node_attributes("Traffic Reset : 24 Days Left")["is_info_node"] is True
prof = db.upsert_node_profile("sub_1::US-01", {"provider_slug": "sub_1", "node_name": "US-01", "ip_type": "residential", "isp": "Comcast", "is_hosting": False, "manual_override": True, "unlock": {"chatgpt": "yes", "claude": "yes", "netflix": "full", "youtube": "US"}})
assert prof["ip_type"] == "residential" and prof["manual_override"] is True and prof["unlock"]["netflix"] == "full"

# 测试局域网设备命名、设备级分流导出与异常流量哨兵
dev = db.upsert_device("192.168.8.50", alias="客厅 Apple TV", category="tv", policy_override="🇸🇬 新加坡")
assert dev["alias"] == "客厅 Apple TV"
server.sync_devices_export(db)
assert os.path.isfile(os.path.join("${WS_SETUP}", "runtime", "devices.json"))
assert db.add_sentinel_event("traffic_spike", "warning", "192.168.8.50", "流量突发", "测试详情") is True
assert db.add_sentinel_event("traffic_spike", "warning", "192.168.8.50", "流量突发", "1小时内去重") is False
assert len(db.list_sentinel_events()) >= 1
db.ack_all_sentinel_events()
assert all(e["acknowledged"] for e in db.list_sentinel_events())

db.clear_proxy_records()
assert db.list_proxy_records()["stats"]["total"] == 0

# 测试区域转发组与服务分流预置及自定义修改 + routing.json 导出
regions = db.list_region_groups()
services = db.list_service_routes()
assert len(regions) >= 5 and len(services) >= 6, "default routing seeded"
kr = db.create_region_group("🇰🇷 韩国", strategy="load-balance", filter_regex="(?i)(韩|KR)", providers=["sub_1"], priority=55)
assert db.get_region_group(kr["id"])["strategy"] == "load-balance"
server.sync_routing_export(db)
assert os.path.isfile(os.path.join("${WS_SETUP}", "runtime", "routing.json"))

# 测试 DNS 优化与广告拦截配置、校验与 dns.json 导出
assert len(server.validate_dns_payload({"default_nameserver": ["127.0.0.1"]})) > 0, "should reject loopback default_nameserver"
dns_cfg = db.set_dns_config({
    "adblock_enabled": True,
    "adblock_action": "REJECT-DROP",
    "cache_algorithm": "arc",
    "use_hosts": True,
    "default_nameserver": ["223.5.5.5", "119.29.29.29"],
    "nameserver": ["quic://dns.alidns.com:853", "https://doh.pub/dns-query"],
    "extra_fake_ip_filter": ["+.nintendo.net"],
    "hosts": [{"domain": "nas.lan", "ip": "192.168.8.10"}],
})
assert dns_cfg["cache_algorithm"] == "arc"
server.sync_dns_export(db)
assert os.path.isfile(os.path.join("${WS_SETUP}", "runtime", "dns.json"))

# 测试智能路径竞速（直连 vs 区域代理）与成本感知省流评分模型
smart_doms = db.list_smart_domains()
assert len(smart_doms) >= 8, "default smart watch domains seeded"
db.add_smart_domain("example-fast.org", "测试直连优先")
db.add_smart_domain("example-blocked.org", "测试代理优先")
# 场景1: DIRECT 30ms 100% vs 香港 60ms 100% -> 应推荐 DIRECT（省流且更快）
db.record_path_probe("example-fast.org", "DIRECT", True, "200", 30)
db.record_path_probe("example-fast.org", "DIRECT", True, "200", 34)
db.record_path_probe("example-fast.org", "🇭🇰 香港", True, "200", 60)
# 场景2: DIRECT 超时失败 vs 香港 50ms 100% -> 应推荐 🇭🇰 香港
db.record_path_probe("example-blocked.org", "DIRECT", False, "000", 0)
db.record_path_probe("example-blocked.org", "🇭🇰 香港", True, "200", 50)
smart_ov = db.compute_smart_overview(current_rule_resolver=lambda dom: "Proxy")
by_dom = {d["domain"]: d for d in smart_ov["domains"]}
assert by_dom["example-fast.org"]["needs_proxy"] is False and by_dom["example-fast.org"]["recommended_policy"] == "DIRECT"
assert by_dom["example-fast.org"]["can_optimize"] is True
assert by_dom["example-blocked.org"]["needs_proxy"] is True and by_dom["example-blocked.org"]["recommended_policy"] == "🇭🇰 香港"
assert len(smart_ov["recommendations"]) >= 2
# 测试一键采纳写回 custom_rules 并去重覆盖
server.apply_smart_rules_to_custom(db, [
    {"domain": "example-fast.org", "policy": "DIRECT"},
    {"domain": "example-blocked.org", "policy": "🇭🇰 香港"},
])
cr_after = db.get_custom_rules()
assert "- DOMAIN-SUFFIX,example-fast.org,DIRECT" in cr_after
assert "- DOMAIN-SUFFIX,example-blocked.org,🇭🇰 香港" in cr_after
db.delete_smart_domain("example-fast.org")
db.delete_smart_domain("example-blocked.org")
assert server.preview_rule_match("tracker.opentrackr.org", "")["policy"] == "DIRECT"
assert server.preview_rule_match("router.bittorrent.com", "")["policy"] == "DIRECT"

# 测试内网域名反代 (Caddy + Split-Horizon DNS) SQLite CRUD、Caddyfile 生成与脱敏
db.set_ingress_config({"enabled": True, "tls_mode": "cloudflare", "cf_api_token": "cf_secret_tok_123", "acme_email": "ops@tdzero.com"})
r_kura = db.create_ingress_route("kura.tdzero.com", server.normalize_ingress_upstream("192.168.8.7:8686"), note="Kura 内网直达")
assert r_kura["upstream"] == "http://192.168.8.7:8686"
server.sync_ingress_export(db)
caddy_real = open(os.path.join("${WS_SETUP}", "runtime", "caddy", "Caddyfile"), encoding="utf-8").read()
assert "dns cloudflare cf_secret_tok_123" in caddy_real and "reverse_proxy http://192.168.8.7:8686" in caddy_real
caddy_redacted = server.render_caddyfile(db.get_ingress_config(), db.list_ingress_routes(), redact_token=True)
assert "cf_secret_tok_123" not in caddy_redacted and "***CF_API_TOKEN***" in caddy_redacted
caddy_fallback = server.render_caddyfile({"enabled": True, "tls_mode": "cloudflare", "cf_api_token": ""}, db.list_ingress_routes())
assert "tls internal" in caddy_fallback

# 测试 op.local 80 端口反代自动适配（继承 cloudflare 时自动降为 http:// 80 端口）与 mDNS 报文解析/构建
r_op = db.create_ingress_route("op.local", "http://127.0.0.1:8081", tls_mode="inherit", note="控制台 80 端口")
server.sync_ingress_export(db)
caddy_with_op = open(os.path.join("${WS_SETUP}", "runtime", "caddy", "Caddyfile"), encoding="utf-8").read()
assert "http://op.local {" in caddy_with_op and "reverse_proxy http://127.0.0.1:8081" in caddy_with_op
# 构造标准 mDNS 查询报文测试 op.local 解析与响应
mdns_q = b"\x00\x00\x00\x00\x00\x01\x00\x00\x00\x00\x00\x00\x02op\x05local\x00\x00\x01\x00\x01"
assert server._parse_mdns_query_names(mdns_q) == ["op.local"]
mdns_r = server._build_mdns_response("op.local", "192.168.8.190")
assert mdns_r[:4] == b"\x00\x00\x84\x00" and b"\xc0\xa8\x08\xbe" in mdns_r

# 测试动态策略目录（基础 + 区域 + 机场 + 服务组）与区域规则零警告校验
pol_catalog = server.get_available_policies(db)
assert "🇭🇰 香港" in pol_catalog["valid_names"] and "🇯🇵 日本" in pol_catalog["valid_names"]
assert any(n.startswith("Auto-") for n in pol_catalog["valid_names"])
val_region = server.validate_and_fix_rules(
    "- DOMAIN-SUFFIX,example-hk.com,🇭🇰 香港\n- DOMAIN-SUFFIX,dmm.co.jp,🇯🇵 日本\n",
    extra_valid_policies=pol_catalog["valid_names"],
)
assert val_region["valid"] is True and val_region["issue_count"] == 0, f"unexpected issues: {val_region['issues']}"
PYEOF
  pass "webui/server.py SQLite 多机场、订阅解析、规则体检修复与命中预览全部通过"
fi

# 8.5 验证多机场 + 区域策略组 + 业务服务分流渲染到 config.yaml
cp -f "${WS_UPD}/runtime/providers/primary.yaml" "${WS_SETUP}/runtime/providers/sub_1.yaml"
cp -f "${WS_UPD}/runtime/providers/primary.yaml" "${WS_SETUP}/runtime/providers/sub_2.yaml"
for sf in adblock.mrs svc-ai.mrs svc-youtube.mrs svc-netflix.mrs svc-telegram.mrs svc-telegram-ip.mrs svc-github.mrs svc-google.mrs svc-apple.mrs; do
  printf '0123456789abcdef0123456789abcdef' > "${WS_SETUP}/runtime/ruleset/${sf}"
done
PATH="${WS_SETUP}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_SETUP" \
  SLIPSTREAM_SKIP_ROOT_CHECK=1 \
  SLIPSTREAM_LOCK_DIR="${WS_SETUP}/locks" \
  bash "${WS_SETUP}/scripts/update.sh" --init --skip-fetch >/dev/null 2>&1

multi_cfg="$(cat "${WS_SETUP}/runtime/config.yaml")"
assert_contains "$multi_cfg" 'path: ./providers/sub_1.yaml' "多机场渲染注入 sub_1 provider"
assert_contains "$multi_cfg" 'path: ./providers/sub_2.yaml' "多机场渲染注入 sub_2 provider"
assert_not_contains "$multi_cfg" 'sub_3.yaml' "多机场渲染跳过已停用的机场"
assert_contains "$multi_cfg" '"Auto-主力机场", "Auto-日本专线"' "多机场 Proxy 组按优先级包含全部启用机场"
assert_contains "$multi_cfg" 'name: "🇭🇰 香港"' "区域策略组渲染香港 url-test 组"
assert_contains "$multi_cfg" "filter: '(?i)(港|HK|Hong\\s?Kong|🇭🇰)'" "区域过滤正则使用 YAML 单引号避免 \\s 转义报错"
assert_contains "$multi_cfg" 'name: "🇰🇷 韩国"' "区域策略组渲染自定义韩国 load-balance 组"
assert_contains "$multi_cfg" 'strategy: consistent-hashing' "load-balance 区域组配置一致性哈希"
assert_contains "$multi_cfg" 'RULE-SET,svc-netflix,Netflix' "业务服务分流规则注入 Netflix"
assert_contains "$multi_cfg" 'RULE-SET,svc-telegram-ip,Telegram,no-resolve' "业务服务分流规则注入 Telegram IP"
assert_contains "$multi_cfg" 'cache-algorithm: arc' "DNS 优化启用 ARC 缓存算法"
assert_contains "$multi_cfg" '"nas.lan": 192.168.8.10' "内网 Hosts 静态解析正确渲染"
assert_contains "$multi_cfg" '"+.nintendo.net"' "自定义 Fake-IP 排除白名单正确渲染"
assert_contains "$multi_cfg" 'RULE-SET,adblock,REJECT-DROP' "去广告规则集正确注入"
assert_contains "$multi_cfg" 'SRC-IP-CIDR,192.168.8.50/32,🇸🇬 新加坡' "设备级专属分流规则正确注入"
assert_contains "$multi_cfg" 'DOMAIN-KEYWORD,tracker,DIRECT' "PT/BT Tracker 兜底直连规则正确注入"
assert_contains "$multi_cfg" 'DST-PORT,6881-6889,DIRECT' "PT/BT 常用端口兜底直连规则正确注入"
assert_contains "$multi_cfg" '"router.bittorrent.com"' "PT/BT DHT 域名已加入 fake-ip-filter"
assert_contains "$multi_cfg" '"kura.tdzero.com": 192.168.50.2' "内网反代域名自动注入 hosts 指向 Slipstream VM"
assert_contains "$multi_cfg" 'DOMAIN,kura.tdzero.com,DIRECT' "内网反代域名自动注入最高优先级 DIRECT 规则"
assert_contains "$multi_cfg" '"op.local": 192.168.50.2' "op.local 自动注入 hosts 指向 Slipstream VM"
assert_contains "$multi_cfg" 'DOMAIN,op.local,DIRECT' "op.local 自动注入 DIRECT 规则"
assert_contains "$multi_cfg" 'use: [sub_1, sub_2]' "多机场 Manual 组汇总全部启用机场"

# 8.6 验证含 & 参数的订阅链接写入 .env 后可被 bash load_env 完整读取（不被 & 截断）
loaded_sub="$(SLIPSTREAM_ROOT="$WS_SETUP" bash -c 'source "${SLIPSTREAM_ROOT}/scripts/lib/common.sh"; load_env; printf "%s" "$SUB_URL_PRIMARY"')"
assert_eq "https://a.example/sub?token=1&flag=clash" "$loaded_sub" "含 & 参数的机场订阅 URL 可被 bash load_env 完整读取"

# 8.7 self-update.sh 离线 zip 自更新测试（验证版本升级且严格保留 .env / SQLite / custom-rules.yaml）
printf 'MY_CUSTOM_RULE_MARKER\n' >> "${WS_SETUP}/config/custom-rules.yaml"
printf '9.9.9\n' > "${WS_PACK}/VERSION"
UPD_ZIP="${TMP_BASE}/slipstream-upgrade-9.9.9.zip"
PATH="${WS_PACK}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_PACK" \
  bash "${WS_PACK}/scripts/pack-release.sh" --skip-images --skip-ruleset -o "$UPD_ZIP" >/dev/null 2>&1

PATH="${WS_SETUP}/bin:${PATH}" \
  SLIPSTREAM_ROOT="$WS_SETUP" \
  SLIPSTREAM_SKIP_ROOT_CHECK=1 \
  SLIPSTREAM_LOCK_DIR="${WS_SETUP}/locks" \
  bash "${WS_SETUP}/scripts/self-update.sh" --zip "$UPD_ZIP" --skip-reload >/dev/null 2>&1

assert_eq "9.9.9" "$(tr -d '[:space:]' < "${WS_SETUP}/VERSION")" "self-update.sh 成功更新 VERSION"
assert_contains "$(cat "${WS_SETUP}/config/custom-rules.yaml")" "MY_CUSTOM_RULE_MARKER" "self-update.sh 完整保留 custom-rules.yaml"
assert_eq "1" "$( [[ -s "${WS_SETUP}/runtime/slipstream.db" ]] && echo 1 || echo 0 )" "self-update.sh 完整保留 SQLite 数据库"
assert_contains "$(cat "${WS_SETUP}/.env")" "VM_STATIC_IP=192.168.50.2/24" "self-update.sh 完整保留 .env 配置"

echo ""
echo "========================================"
printf '测试结果: %d 通过, %d 失败\n' "$PASS_COUNT" "$FAIL_COUNT"
echo "========================================"

if [[ "$FAIL_COUNT" -gt 0 ]]; then
  exit 1
fi
