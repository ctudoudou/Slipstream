#!/usr/bin/env python3
"""Slipstream 轻量级 Web 管理控制台（仅使用 Python 3 标准库，零外部依赖）。"""

import hmac
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import ThreadingMixIn

ROOT_DIR = os.environ.get(
    "SLIPSTREAM_ROOT",
    os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..")),
)
ENV_FILE = os.path.join(ROOT_DIR, ".env")
CUSTOM_RULES_FILE = os.path.join(ROOT_DIR, "config", "custom-rules.yaml")
VERSION_FILE = os.path.join(ROOT_DIR, "VERSION")
INDEX_HTML = os.path.join(os.path.dirname(os.path.abspath(__file__)), "index.html")

EDITABLE_ENV_KEYS = (
    "SUB_URL_PRIMARY",
    "SUB_URL_BACKUP",
    "SUB_FETCH_MODE",
    "SUB_FETCH_PROXY",
    "RULESET_BASE",
    "IPV6_ENABLE",
    "HEALTH_FAIL_THRESHOLD",
    "HEALTH_RESTART_COOLDOWN",
    "UPDATE_CHECK_REPO",
    "NOTIFY_TYPE",
    "TG_BOT_TOKEN",
    "TG_CHAT_ID",
    "BARK_URL",
    "WEBHOOK_URL",
)


def read_env_dict():
    data = {
        "ADMIN_PORT": "8081",
        "WEBUI_PORT": "8080",
        "API_PORT": "9090",
        "MIXED_PORT": "7890",
        "API_SECRET": "",
        "SUB_URL_PRIMARY": "",
        "SUB_URL_BACKUP": "",
        "SUB_FETCH_MODE": "auto",
        "SUB_FETCH_PROXY": "",
        "RULESET_BASE": "https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo",
        "IPV6_ENABLE": "false",
        "HEALTH_FAIL_THRESHOLD": "3",
        "HEALTH_RESTART_COOLDOWN": "600",
        "UPDATE_CHECK_REPO": "ctudoudou/Slipstream",
        "NOTIFY_TYPE": "none",
        "TG_BOT_TOKEN": "",
        "TG_CHAT_ID": "",
        "BARK_URL": "",
        "WEBHOOK_URL": "",
        "MIHOMO_IMAGE": "",
        "METACUBEXD_IMAGE": "",
    }
    if not os.path.isfile(ENV_FILE):
        return data
    with open(ENV_FILE, "r", encoding="utf-8") as fh:
        for raw in fh:
            line = raw.strip()
            if not line or line.startswith("#") or "=" not in line:
                continue
            k, v = line.split("=", 1)
            k = k.strip()
            v = v.strip()
            if len(v) >= 2 and ((v[0] == v[-1] == '"') or (v[0] == v[-1] == "'")):
                v = v[1:-1]
            data[k] = v
    return data


def write_env_updates(updates):
    lines = []
    if os.path.isfile(ENV_FILE):
        with open(ENV_FILE, "r", encoding="utf-8") as fh:
            lines = fh.read().splitlines()

    remaining = dict(updates)
    new_lines = []
    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in stripped:
            k = stripped.split("=", 1)[0].strip()
            if k in remaining:
                new_lines.append("{}={}".format(k, remaining.pop(k)))
                continue
        new_lines.append(line)

    for k, v in remaining.items():
        new_lines.append("{}={}".format(k, v))

    tmp_path = "{}.tmp.{}".format(ENV_FILE, os.getpid())
    with open(tmp_path, "w", encoding="utf-8") as fh:
        fh.write("\n".join(new_lines) + "\n")
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, ENV_FILE)


def validate_config_payload(payload):
    errors = []
    for k in EDITABLE_ENV_KEYS:
        if k in payload:
            val = str(payload[k]).strip()
            if "\n" in val or "\r" in val:
                errors.append("{} 不能包含换行符".format(k))

    def is_http_url(u):
        return bool(re.match(r"^https?://\S+$", u))

    sub_primary = str(payload.get("SUB_URL_PRIMARY", "")).strip()
    sub_backup = str(payload.get("SUB_URL_BACKUP", "")).strip()
    if sub_primary and not is_http_url(sub_primary):
        errors.append("SUB_URL_PRIMARY 必须为有效的 http(s):// 链接")
    if sub_backup and not is_http_url(sub_backup):
        errors.append("SUB_URL_BACKUP 必须为有效的 http(s):// 链接")
    if sub_backup and not sub_primary:
        errors.append("填写备用订阅时必须同时填写主订阅")

    fetch_mode = str(payload.get("SUB_FETCH_MODE", "auto")).strip()
    fetch_proxy = str(payload.get("SUB_FETCH_PROXY", "")).strip()
    if fetch_mode not in ("auto", "direct", "proxy"):
        errors.append("SUB_FETCH_MODE 必须为 auto / direct / proxy")
    if fetch_mode == "proxy" and not fetch_proxy:
        errors.append("SUB_FETCH_MODE=proxy 时必须填写 SUB_FETCH_PROXY")

    ruleset_base = str(payload.get("RULESET_BASE", "")).strip()
    if ruleset_base and not is_http_url(ruleset_base):
        errors.append("RULESET_BASE 必须为有效的 http(s):// 链接")

    ipv6 = str(payload.get("IPV6_ENABLE", "false")).strip()
    if ipv6 not in ("true", "false"):
        errors.append("IPV6_ENABLE 必须为 true 或 false")

    notify_type = str(payload.get("NOTIFY_TYPE", "none")).strip()
    if notify_type not in ("none", "telegram", "bark", "webhook"):
        errors.append("NOTIFY_TYPE 必须为 none / telegram / bark / webhook")

    for num_key, min_val in (("HEALTH_FAIL_THRESHOLD", 1), ("HEALTH_RESTART_COOLDOWN", 0)):
        if num_key in payload:
            raw = str(payload[num_key]).strip()
            if not raw.isdigit() or int(raw) < min_val:
                errors.append("{} 必须为不小于 {} 的整数".format(num_key, min_val))

    return errors


def read_version():
    if os.path.isfile(VERSION_FILE):
        with open(VERSION_FILE, "r", encoding="utf-8") as fh:
            return fh.read().strip() or "0.0.0"
    return "0.0.0"


def run_script(args, timeout=180):
    env = os.environ.copy()
    env["SLIPSTREAM_ROOT"] = ROOT_DIR
    try:
        proc = subprocess.run(
            args,
            cwd=ROOT_DIR,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            universal_newlines=True,
            timeout=timeout,
        )
        return proc.returncode, proc.stdout
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout or ""
        return 124, out + "\n[ERROR] 执行超时 ({}s)".format(timeout)
    except Exception as exc:
        return 1, "[ERROR] 执行失败: {}".format(exc)


def fetch_clash_json(api_port, api_secret, path):
    url = "http://127.0.0.1:{}{}".format(api_port, path)
    req = urllib.request.Request(url)
    if api_secret:
        req.add_header("Authorization", "Bearer {}".format(api_secret))
    try:
        with urllib.request.urlopen(req, timeout=2) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None


def inspect_container(name):
    try:
        proc = subprocess.run(
            [
                "docker",
                "inspect",
                "-f",
                "{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}",
                name,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            universal_newlines=True,
            timeout=3,
        )
        if proc.returncode == 0 and "|" in proc.stdout:
            st, hl = proc.stdout.strip().split("|", 1)
            return {"status": st, "health": hl}
    except Exception:
        pass
    return {"status": "unknown", "health": "n/a"}


def read_health_state():
    candidates = []
    if os.environ.get("SLIPSTREAM_STATE_FILE"):
        candidates.append(os.environ["SLIPSTREAM_STATE_FILE"])
    candidates.extend(["/run/slipstream/health_state", "/tmp/slipstream_health_state"])
    for path in candidates:
        if os.path.isfile(path):
            state = {}
            with open(path, "r", encoding="utf-8") as fh:
                for line in fh:
                    if "=" in line:
                        k, v = line.strip().split("=", 1)
                        state[k] = v
            return state
    return {}


def read_update_status():
    candidates = []
    if os.environ.get("SLIPSTREAM_UPDATE_STATE_FILE"):
        candidates.append(os.environ["SLIPSTREAM_UPDATE_STATE_FILE"])
    candidates.extend(["/run/slipstream/update_status.json", "/tmp/slipstream_update_status.json"])
    for path in candidates:
        if os.path.isfile(path):
            try:
                with open(path, "r", encoding="utf-8") as fh:
                    return json.load(fh)
            except Exception:
                pass
    return None


def list_backups():
    backup_dir = os.path.join(ROOT_DIR, "runtime", "backups")
    if not os.path.isdir(backup_dir):
        return []
    files = []
    for name in os.listdir(backup_dir):
        if name.startswith("config.") and name.endswith(".yaml"):
            full = os.path.join(backup_dir, name)
            if os.path.isfile(full):
                stat = os.stat(full)
                files.append((stat.st_mtime, name, stat.st_size))
    files.sort(key=lambda item: item[0], reverse=True)
    return [
        {"index": idx + 1, "name": item[1], "size": item[2]}
        for idx, item in enumerate(files)
    ]


class ThreadingHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class AdminHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write("[slipstream-admin] {} - {}\n".format(self.address_string(), fmt % args))

    def _send_json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self):
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        if length > 1024 * 1024:
            raise ValueError("请求体过大")
        raw = self.rfile.read(length).decode("utf-8")
        return json.loads(raw)

    def _check_auth(self):
        env_data = read_env_dict()
        secret = env_data.get("API_SECRET", "")
        if not secret:
            self._send_json(503, {"error": "API_SECRET 未配置"})
            return False
        auth = self.headers.get("Authorization", "")
        token = ""
        if auth.startswith("Bearer "):
            token = auth[7:].strip()
        if not token or not hmac.compare_digest(token, secret):
            self._send_json(401, {"error": "鉴权失败，请检查 API_SECRET"})
            return False
        return True

    def do_GET(self):
        path = self.path.split("?", 1)[0]
        if path in ("/", "/index.html"):
            if not os.path.isfile(INDEX_HTML):
                self._send_json(404, {"error": "index.html not found"})
                return
            with open(INDEX_HTML, "rb") as fh:
                content = fh.read()
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(content)))
            self.end_headers()
            self.wfile.write(content)
            return

        if not path.startswith("/api/"):
            self._send_json(404, {"error": "Not found"})
            return

        if not self._check_auth():
            return

        if path == "/api/auth/check":
            self._send_json(200, {"ok": True})
            return

        if path == "/api/status":
            env_data = read_env_dict()
            api_port = env_data.get("API_PORT", "9090")
            api_secret = env_data.get("API_SECRET", "")
            ver_obj = fetch_clash_json(api_port, api_secret, "/version") or {}
            groups = {}
            for grp in ("Proxy", "Auto-Primary", "Auto-Backup", "AI"):
                info = fetch_clash_json(api_port, api_secret, "/proxies/{}".format(grp))
                if info and "now" in info:
                    groups[grp] = info["now"]

            self._send_json(
                200,
                {
                    "version": read_version(),
                    "mihomo_version": ver_obj.get("version", "offline"),
                    "mihomo_image": env_data.get("MIHOMO_IMAGE", ""),
                    "webui_port": env_data.get("WEBUI_PORT", "8080"),
                    "api_port": api_port,
                    "admin_port": env_data.get("ADMIN_PORT", "8081"),
                    "subscription_configured": bool(env_data.get("SUB_URL_PRIMARY", "")),
                    "containers": {
                        "slipstream-core": inspect_container("slipstream-core"),
                        "slipstream-ui": inspect_container("slipstream-ui"),
                    },
                    "groups": groups,
                    "health_state": read_health_state(),
                    "update_status": read_update_status(),
                    "backups": list_backups(),
                },
            )
            return

        if path == "/api/config":
            env_data = read_env_dict()
            cfg = {k: env_data.get(k, "") for k in EDITABLE_ENV_KEYS}
            custom_rules = ""
            if os.path.isfile(CUSTOM_RULES_FILE):
                with open(CUSTOM_RULES_FILE, "r", encoding="utf-8") as fh:
                    custom_rules = fh.read()
            self._send_json(200, {"config": cfg, "custom_rules": custom_rules})
            return

        self._send_json(404, {"error": "Unknown API endpoint"})

    def do_PUT(self):
        path = self.path.split("?", 1)[0]
        if not path.startswith("/api/"):
            self._send_json(404, {"error": "Not found"})
            return
        if not self._check_auth():
            return

        if path == "/api/config":
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": "无效 JSON: {}".format(exc)})
                return

            cfg = body.get("config")
            if isinstance(cfg, dict):
                merged = read_env_dict()
                for k in EDITABLE_ENV_KEYS:
                    if k in cfg:
                        merged[k] = str(cfg[k]).strip()
                errors = validate_config_payload(merged)
                if errors:
                    self._send_json(400, {"error": "；".join(errors)})
                    return
                updates = {k: merged[k] for k in EDITABLE_ENV_KEYS if k in cfg}
                if updates:
                    write_env_updates(updates)

            if "custom_rules" in body and isinstance(body["custom_rules"], str):
                tmp_rules = "{}.tmp.{}".format(CUSTOM_RULES_FILE, os.getpid())
                with open(tmp_rules, "w", encoding="utf-8") as fh:
                    fh.write(body["custom_rules"])
                os.replace(tmp_rules, CUSTOM_RULES_FILE)

            apply_now = bool(body.get("apply", True))
            skip_fetch = bool(body.get("skip_fetch", False))
            if not apply_now:
                self._send_json(200, {"ok": True, "output": "配置已保存（未触发重载）"})
                return

            cmd = [os.path.join(ROOT_DIR, "scripts", "update.sh")]
            if skip_fetch:
                cmd.append("--skip-fetch")
            rc, out = run_script(cmd)
            self._send_json(200 if rc == 0 else 500, {"ok": rc == 0, "returncode": rc, "output": out})
            return

        self._send_json(404, {"error": "Unknown API endpoint"})

    def do_POST(self):
        path = self.path.split("?", 1)[0]
        if not path.startswith("/api/"):
            self._send_json(404, {"error": "Not found"})
            return
        if not self._check_auth():
            return

        try:
            body = self._read_json_body()
        except Exception as exc:
            self._send_json(400, {"error": "无效 JSON: {}".format(exc)})
            return

        if path == "/api/actions/update":
            cmd = [os.path.join(ROOT_DIR, "scripts", "update.sh")]
            if body.get("force"):
                cmd.append("--force")
            if body.get("skip_fetch"):
                cmd.append("--skip-fetch")
            rc, out = run_script(cmd)
            self._send_json(200 if rc == 0 else 500, {"ok": rc == 0, "returncode": rc, "output": out})
            return

        if path == "/api/actions/rollback":
            target = str(body.get("target", "1")).strip()
            if not (target.isdigit() or re.match(r"^config\.[A-Za-z0-9._-]+\.yaml$", target)):
                self._send_json(400, {"error": "无效的备份目标参数"})
                return
            cmd = [os.path.join(ROOT_DIR, "scripts", "rollback.sh"), target]
            rc, out = run_script(cmd)
            self._send_json(200 if rc == 0 else 500, {"ok": rc == 0, "returncode": rc, "output": out})
            return

        if path == "/api/actions/check-update":
            cmd = [os.path.join(ROOT_DIR, "scripts", "check-update.sh")]
            rc, out = run_script(cmd, timeout=60)
            self._send_json(
                200 if rc == 0 else 500,
                {
                    "ok": rc == 0,
                    "returncode": rc,
                    "output": out,
                    "update_status": read_update_status(),
                },
            )
            return

        if path == "/api/actions/test-notify":
            cmd = [
                os.path.join(ROOT_DIR, "scripts", "lib", "notify.sh"),
                "info",
                "Slipstream 测试通知",
                "来自 Web 管理控制台的告警通道连通性测试。",
            ]
            rc, out = run_script(cmd, timeout=20)
            self._send_json(200 if rc == 0 else 500, {"ok": rc == 0, "returncode": rc, "output": out})
            return

        self._send_json(404, {"error": "Unknown API endpoint"})


def main():
    env_data = read_env_dict()
    bind_host = os.environ.get("SLIPSTREAM_ADMIN_HOST", "0.0.0.0")
    port = int(os.environ.get("SLIPSTREAM_ADMIN_PORT", env_data.get("ADMIN_PORT", "8081")))
    server = ThreadingHTTPServer((bind_host, port), AdminHandler)
    sys.stderr.write("[slipstream-admin] Listening on http://{}:{}\n".format(bind_host, port))
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
