#!/usr/bin/env python3
"""Slipstream 轻量级 Web 管理控制台（仅使用 Python 3 标准库，零外部依赖）。"""

import gzip
import hmac
import ipaddress
import json
import mimetypes
import os
import re
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from socketserver import ThreadingMixIn

WEBUI_DIR = os.path.dirname(os.path.abspath(__file__))
if WEBUI_DIR not in sys.path:
    sys.path.insert(0, WEBUI_DIR)
from db import SlipstreamDB

ROOT_DIR = os.environ.get(
    "SLIPSTREAM_ROOT",
    os.path.abspath(os.path.join(WEBUI_DIR, "..")),
)
ENV_FILE = os.path.join(ROOT_DIR, ".env")
CUSTOM_RULES_FILE = os.path.join(ROOT_DIR, "config", "custom-rules.yaml")
SUBSCRIPTIONS_JSON_FILE = os.path.join(ROOT_DIR, "runtime", "subscriptions.json")
ROUTING_JSON_FILE = os.path.join(ROOT_DIR, "runtime", "routing.json")
DNS_JSON_FILE = os.path.join(ROOT_DIR, "runtime", "dns.json")
DEVICES_JSON_FILE = os.path.join(ROOT_DIR, "runtime", "devices.json")
INGRESS_JSON_FILE = os.path.join(ROOT_DIR, "runtime", "ingress.json")
CADDY_DIR = os.path.join(ROOT_DIR, "runtime", "caddy")
CADDYFILE_PATH = os.path.join(CADDY_DIR, "Caddyfile")
CADDY_ROOT_CA_PATH = os.path.join(CADDY_DIR, "data", "caddy", "pki", "authorities", "local", "root.crt")
VERSION_FILE = os.path.join(ROOT_DIR, "VERSION")
DIST_DIR = os.path.join(WEBUI_DIR, "dist")
FALLBACK_INDEX_HTML = os.path.join(WEBUI_DIR, "index.html")

_DB_INSTANCE = None


def get_db():
    global _DB_INSTANCE
    db_path = os.environ.get("SLIPSTREAM_DB_PATH", os.path.join(ROOT_DIR, "runtime", "slipstream.db"))
    if _DB_INSTANCE is None or _DB_INSTANCE.db_path != db_path:
        _DB_INSTANCE = SlipstreamDB(db_path)
        env_data = read_env_dict()
        editable_defaults = {k: env_data.get(k, "") for k in EDITABLE_ENV_KEYS}
        rules_text = ""
        if os.path.isfile(CUSTOM_RULES_FILE):
            with open(CUSTOM_RULES_FILE, "r", encoding="utf-8") as fh:
                rules_text = fh.read()
        _DB_INSTANCE.bootstrap_if_empty(editable_defaults, rules_text)
        sync_subscriptions_export(_DB_INSTANCE, sync_env=False)
        sync_routing_export(_DB_INSTANCE)
        sync_dns_export(_DB_INSTANCE)
        sync_devices_export(_DB_INSTANCE)
        sync_ingress_export(_DB_INSTANCE)
    return _DB_INSTANCE


def sync_devices_export(db):
    """将 SQLite 中的局域网设备策略导出到 runtime/devices.json。"""
    devs = db.list_devices()
    os.makedirs(os.path.dirname(DEVICES_JSON_FILE), exist_ok=True)
    tmp_path = "{}.tmp.{}".format(DEVICES_JSON_FILE, os.getpid())
    with open(tmp_path, "w", encoding="utf-8") as fh:
        json.dump(devs, fh, ensure_ascii=False, indent=2)
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, DEVICES_JSON_FILE)
    return devs


LOCAL_ONLY_SUFFIXES = (".local", ".lan", ".home.arpa", ".internal", ".localhost")


def is_local_only_domain(domain):
    d = (domain or "").strip().lower().rstrip(".")
    return any(d.endswith(sfx) for sfx in LOCAL_ONLY_SUFFIXES)


def render_caddyfile(cfg, routes, redact_token=False):
    """根据 SQLite 中的内网反代配置生成标准 Caddyfile（支持 Cloudflare DNS-01 / 本地内部 CA / HTTP 80 端口）。"""
    lines = [
        "# Slipstream 内网域名反代配置（由 Web 控制台自动生成，请勿手动编辑）",
        "{",
        "    admin localhost:2019",
    ]
    email = (cfg.get("acme_email") or "").strip()
    if email:
        lines.append("    email {}".format(email))
    lines.append("}")
    lines.append("")

    default_tls = (cfg.get("tls_mode") or "cloudflare").strip()
    cf_token = (cfg.get("cf_api_token") or "").strip()
    enabled_routes = [r for r in (routes or []) if r.get("enabled")]

    if not enabled_routes:
        lines.append("# 当前暂无启用的内网反代域名")
        return "\n".join(lines) + "\n"

    for r in enabled_routes:
        dom = (r.get("domain") or "").strip().lower()
        upstream = (r.get("upstream") or "").strip()
        if not dom or not upstream:
            continue
        rmode = (r.get("tls_mode") or "inherit").strip()
        eff_mode = default_tls if rmode == "inherit" else rmode

        # .local / .lan 等纯内网保留后缀无法签发公网 Let's Encrypt 证书，继承 cloudflare 时自动切为 HTTP 80 端口
        if is_local_only_domain(dom) and eff_mode == "cloudflare":
            eff_mode = "http"

        if eff_mode == "http":
            lines.append("http://{} {{".format(dom))
        else:
            lines.append("{} {{".format(dom))
            if eff_mode == "cloudflare" and cf_token:
                shown_token = "***CF_API_TOKEN***" if redact_token else cf_token
                lines.append("    tls {")
                lines.append("        dns cloudflare {}".format(shown_token))
                lines.append("        resolvers 223.5.5.5 119.29.29.29")
                lines.append("        propagation_timeout 2m")
                lines.append("    }")
            else:
                lines.append("    tls internal")

        if r.get("insecure_skip_verify"):
            lines.append("    reverse_proxy {} {{".format(upstream))
            lines.append("        transport http {")
            lines.append("            tls_insecure_skip_verify")
            lines.append("        }")
            lines.append("    }")
        else:
            lines.append("    reverse_proxy {}".format(upstream))
        lines.append("}")
        lines.append("")

    return "\n".join(lines)


def sync_ingress_export(db):
    """将内网反代配置原子导出为 runtime/ingress.json 与 runtime/caddy/Caddyfile。"""
    cfg = db.get_ingress_config()
    routes = db.list_ingress_routes()
    payload = {
        "config": {
            "enabled": bool(cfg.get("enabled")),
            "tls_mode": cfg.get("tls_mode", "cloudflare"),
            "listen_ip": cfg.get("listen_ip", ""),
            "acme_email": cfg.get("acme_email", ""),
            "has_cf_token": bool((cfg.get("cf_api_token") or "").strip()),
        },
        "routes": routes,
    }
    os.makedirs(os.path.dirname(INGRESS_JSON_FILE), exist_ok=True)
    tmp_json = "{}.tmp.{}".format(INGRESS_JSON_FILE, os.getpid())
    with open(tmp_json, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)
    os.chmod(tmp_json, 0o600)
    os.replace(tmp_json, INGRESS_JSON_FILE)

    os.makedirs(CADDY_DIR, exist_ok=True)
    caddy_text = render_caddyfile(cfg, routes, redact_token=False)
    tmp_cf = "{}.tmp.{}".format(CADDYFILE_PATH, os.getpid())
    with open(tmp_cf, "w", encoding="utf-8") as fh:
        fh.write(caddy_text)
    os.chmod(tmp_cf, 0o600)
    os.replace(tmp_cf, CADDYFILE_PATH)
    return payload


def normalize_ingress_upstream(raw):
    val = str(raw or "").strip()
    if not val:
        return ""
    if not re.match(r"^https?://", val, re.IGNORECASE):
        val = "http://" + val
    return val.rstrip("/")


def validate_ingress_route_payload(body, partial=False):
    errors = []
    if not partial or "domain" in body:
        dom = str(body.get("domain", "")).strip().lower()
        dom = re.sub(r"^https?://", "", dom).split("/", 1)[0].split(":", 1)[0]
        if not dom or not re.match(r"^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$", dom):
            errors.append("请输入有效的域名（如 app.example.com）")
    if not partial or "upstream" in body:
        up = normalize_ingress_upstream(body.get("upstream", ""))
        if not up or not re.match(r"^https?://[A-Za-z0-9.\[\]:_-]+(?::\d{1,5})?$", up):
            errors.append("请输入有效的内网目标地址（如 192.168.1.10:8080 或 http://192.168.1.10:8080）")
    if "tls_mode" in body:
        if str(body.get("tls_mode", "inherit")).strip() not in ("inherit", "cloudflare", "internal", "http"):
            errors.append("证书模式必须为 inherit / cloudflare / internal / http")
    return errors


def test_ingress_upstream(upstream):
    target = normalize_ingress_upstream(upstream)
    if not target:
        return {"ok": False, "error": "上游地址不能为空", "elapsed_ms": 0}
    t0 = time.monotonic()
    try:
        proc = subprocess.run(
            [
                "curl",
                "-sS",
                "-k",
                "--connect-timeout",
                "4",
                "--max-time",
                "8",
                "-o",
                "/dev/null",
                "-w",
                "%{http_code}",
                target,
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            universal_newlines=True,
            timeout=10,
        )
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        code = (proc.stdout or "").strip() or "000"
        ok = proc.returncode == 0 and code != "000"
        return {
            "ok": ok,
            "target": target,
            "http_code": code,
            "elapsed_ms": elapsed_ms,
            "error": "" if ok else ((proc.stderr or "").strip()[:160] or "无法连接到上游目标"),
        }
    except Exception as exc:
        return {"ok": False, "target": target, "http_code": "000", "elapsed_ms": int((time.monotonic() - t0) * 1000), "error": str(exc)}


def read_arp_mac_map():
    """轻量读取宿主机 ARP 缓存以自动补充设备 MAC 地址。"""
    mac_map = {}
    if os.path.isfile("/proc/net/arp"):
        try:
            with open("/proc/net/arp", "r", encoding="utf-8") as fh:
                for line in fh.readlines()[1:]:
                    parts = line.split()
                    if len(parts) >= 4 and parts[3] != "00:00:00:00:00:00":
                        mac_map[parts[0]] = parts[3]
        except Exception:
            pass
    return mac_map


def check_node_unlock_matrix(db, provider_slug, node_name):
    """临时经目标节点探测 ChatGPT / Claude / Gemini / Netflix / Disney+ / YouTube 真实解锁状态。"""
    env_data = read_env_dict()
    api_port = env_data.get("API_PORT", "9090")
    api_secret = env_data.get("API_SECRET", "")
    mixed_port = env_data.get("MIXED_PORT", "7890")

    proxy_before = fetch_clash_json(api_port, api_secret, "/proxies/Proxy") or {}
    manual_before = fetch_clash_json(api_port, api_secret, "/proxies/Manual") or {}
    prev_proxy = proxy_before.get("now")
    prev_manual = manual_before.get("now")

    def probe_http(url, max_bytes=4096):
        cmd = [
            "curl",
            "-sSL",
            "--connect-timeout",
            "4",
            "--max-time",
            "7",
            "-A",
            "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
            "-x",
            "http://127.0.0.1:{}".format(mixed_port),
            "-w",
            "\n__HTTP_CODE__:%{http_code}",
            url,
        ]
        try:
            proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, timeout=9)
            out = proc.stdout or ""
            code = "000"
            m = re.search(r"__HTTP_CODE__:(\d{3})", out)
            if m:
                code = m.group(1)
                out = out[: m.start()]
            return code, out[:max_bytes]
        except Exception:
            return "000", ""

    t0 = time.monotonic()
    unlock = {}
    try:
        fetch_clash_json(api_port, api_secret, "/proxies/Manual", method="PUT", body_obj={"name": node_name})
        fetch_clash_json(api_port, api_secret, "/proxies/Proxy", method="PUT", body_obj={"name": "Manual"})

        # 1. ChatGPT
        c_code, c_body = probe_http("https://ios.chat.openai.com/public-api/mobile/server_status/v1")
        if c_code in ("200", "401") and "unsupported_country" not in c_body.lower():
            unlock["chatgpt"] = "yes"
        elif c_code == "000":
            unlock["chatgpt"] = "timeout"
        else:
            unlock["chatgpt"] = "no"

        # 2. Claude
        cl_code, cl_body = probe_http("https://claude.ai/login")
        if cl_code in ("200", "302") and "app-unavailable" not in cl_body.lower():
            unlock["claude"] = "yes"
        elif cl_code == "000":
            unlock["claude"] = "timeout"
        else:
            unlock["claude"] = "no"

        # 3. Gemini
        g_code, g_body = probe_http("https://gemini.google.com/")
        if g_code == "200" and "45631641,null,true" in g_body:
            unlock["gemini"] = "yes"
        elif g_code in ("200", "302"):
            unlock["gemini"] = "yes"
        elif g_code == "000":
            unlock["gemini"] = "timeout"
        else:
            unlock["gemini"] = "no"

        # 4. Netflix (80018499 = Breaking Bad, 非自制剧，200=全解锁, 404=仅自制)
        nf_code, _ = probe_http("https://www.netflix.com/title/80018499")
        if nf_code == "200":
            unlock["netflix"] = "full"
        elif nf_code == "404":
            unlock["netflix"] = "originals"
        elif nf_code == "000":
            unlock["netflix"] = "timeout"
        else:
            unlock["netflix"] = "no"

        # 5. Disney+
        dp_code, dp_body = probe_http("https://www.disneyplus.com/")
        if dp_code == "200" and "unavailable" not in dp_body.lower():
            unlock["disney"] = "yes"
        elif dp_code == "000":
            unlock["disney"] = "timeout"
        else:
            unlock["disney"] = "no"

        # 6. YouTube Premium
        yt_code, yt_body = probe_http("https://www.youtube.com/premium", max_bytes=32768)
        m_cc = re.search(r'"countryCode"\s*:\s*"([A-Z]{2})"', yt_body)
        if yt_code == "200":
            unlock["youtube"] = m_cc.group(1) if m_cc else "yes"
        elif yt_code == "000":
            unlock["youtube"] = "timeout"
        else:
            unlock["youtube"] = "no"

        node_key = "{}::{}".format(provider_slug, node_name)
        profile = db.upsert_node_profile(
            node_key,
            {"provider_slug": provider_slug, "node_name": node_name, "unlock": unlock},
        )
        return {"ok": True, "elapsed_ms": int((time.monotonic() - t0) * 1000), "unlock": unlock, "profile": profile}
    except Exception as exc:
        return {"ok": False, "elapsed_ms": int((time.monotonic() - t0) * 1000), "error": str(exc)}
    finally:
        if prev_manual:
            fetch_clash_json(api_port, api_secret, "/proxies/Manual", method="PUT", body_obj={"name": prev_manual})
        if prev_proxy:
            fetch_clash_json(api_port, api_secret, "/proxies/Proxy", method="PUT", body_obj={"name": prev_proxy})


def run_sentinel_scan(db):
    """异常流量哨兵扫描：检测单设备突发大流量与高频广告拦截。"""
    cfg = db.get_sentinel_config()
    if not cfg.get("enabled", True):
        return {"scanned": False, "new_events": 0}

    analytics = db.get_traffic_analytics(hours=1)
    spike_bytes = int(cfg.get("traffic_spike_mb", 500) or 500) * 1024 * 1024
    new_events = 0

    for dev in analytics.get("devices") or []:
        if dev["total"] >= spike_bytes:
            mb = round(dev["total"] / (1024 * 1024), 1)
            label = "{} ({})".format(dev.get("alias"), dev["name"]) if dev.get("alias") else dev["name"]
            created = db.add_sentinel_event(
                "traffic_spike",
                "warning",
                dev["name"],
                "设备流量突发告警: {} ({} MB/小时)".format(label, mb),
                "设备 {} 最近 1 小时累计消耗 {} MB 流量，超过预设阈值 {} MB。".format(label, mb, cfg.get("traffic_spike_mb", 500)),
            )
            if created:
                new_events += 1
                run_script(
                    [
                        os.path.join(ROOT_DIR, "scripts", "lib", "notify.sh"),
                        "warning",
                        "Slipstream 流量异常告警",
                        "设备 {} 最近 1 小时消耗 {} MB 流量，请留意是否异常同步或偷跑。".format(label, mb),
                    ],
                    timeout=10,
                )

    # 检测高频广告拦截/REJECT 异常
    ad_thresh = int(cfg.get("adblock_burst_threshold", 50) or 50)
    rej = db.list_proxy_records(policy="REJECT", limit=300)
    per_ip = {}
    for rec in rej.get("records") or []:
        sip = rec.get("source_ip") or ""
        if sip:
            per_ip[sip] = per_ip.get(sip, 0) + 1
    for sip, cnt in per_ip.items():
        if cnt >= ad_thresh:
            created = db.add_sentinel_event(
                "adblock_burst",
                "info",
                sip,
                "高频广告/拦截请求: {} ({} 次)".format(sip, cnt),
                "设备 {} 近期触发 {} 次 REJECT 拦截（超过阈值 {} 次），可能存在流氓 App 频繁上报。".format(sip, cnt, ad_thresh),
            )
            if created:
                new_events += 1

    return {"scanned": True, "new_events": new_events}


def probe_http_ttfb(domain, proxy_url=""):
    """轻量级 HEAD 探测：测量 TLS + HTTP 首字节耗时 (TTFB) 与可达性，几乎零流量消耗。"""
    url = "https://{}/".format(domain)
    cmd = [
        "curl",
        "-sS",
        "-I",
        "--connect-timeout",
        "3",
        "--max-time",
        "5",
        "-o",
        "/dev/null",
        "-w",
        "%{http_code} %{time_starttransfer}",
    ]
    if proxy_url:
        cmd.extend(["-x", proxy_url])
    cmd.append(url)
    t0 = time.monotonic()
    try:
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, timeout=6)
        parts = (proc.stdout or "").strip().split()
        code = parts[0] if len(parts) >= 1 else "000"
        ttfb_sec = float(parts[1]) if len(parts) >= 2 else (time.monotonic() - t0)
        ttfb_ms = max(1, int(ttfb_sec * 1000))
        ok = proc.returncode == 0 and code != "000" and re.match(r"^[234]\d\d$", code) is not None
        return ok, code, ttfb_ms
    except Exception:
        return False, "000", int((time.monotonic() - t0) * 1000)


def race_domains_across_paths(db, target_domains=None):
    """对观测池域名执行多路径竞速：DIRECT（宿主机直连） vs 已启用的区域策略组（经本机代理）。"""
    env_data = read_env_dict()
    api_port = env_data.get("API_PORT", "9090")
    api_secret = env_data.get("API_SECRET", "")
    mixed_port = env_data.get("MIXED_PORT", "7890")
    local_proxy = "http://127.0.0.1:{}".format(mixed_port)

    if target_domains:
        domains = [d.lower().strip() for d in target_domains if d.strip()]
    else:
        domains = [d["domain"] for d in db.list_smart_domains()]

    if not domains:
        return {"ok": True, "probed": 0, "paths": []}

    # 获取 Proxy 组当前选路与可用候选（选取最多前 4 个启用区域组，避免单次竞速耗时过长）
    proxy_info = fetch_clash_json(api_port, api_secret, "/proxies/Proxy") or {}
    prev_proxy_now = proxy_info.get("now")
    available_in_proxy = set(proxy_info.get("all") or [])

    enabled_regions = [r["name"] for r in db.list_region_groups() if r.get("enabled") and r["name"] in available_in_proxy]
    proxy_paths = enabled_regions[:4]
    if not proxy_paths and prev_proxy_now and prev_proxy_now != "DIRECT":
        proxy_paths = [prev_proxy_now]

    probed_count = 0
    try:
        # 1. 先统一测所有域名的 DIRECT 直连（宿主机直连不经过代理）
        for dom in domains:
            ok, code, ms = probe_http_ttfb(dom, proxy_url="")
            db.record_path_probe(dom, "DIRECT", ok, code, ms)
            probed_count += 1

        # 2. 依次切换 Proxy 策略组测每个区域路径
        for p_name in proxy_paths:
            switched = fetch_clash_json(api_port, api_secret, "/proxies/Proxy", method="PUT", body_obj={"name": p_name})
            if switched is None:
                continue
            for dom in domains:
                ok, code, ms = probe_http_ttfb(dom, proxy_url=local_proxy)
                db.record_path_probe(dom, p_name, ok, code, ms)
                probed_count += 1
    finally:
        if prev_proxy_now:
            fetch_clash_json(api_port, api_secret, "/proxies/Proxy", method="PUT", body_obj={"name": prev_proxy_now})

    return {"ok": True, "probed": probed_count, "paths": ["DIRECT"] + proxy_paths}


def apply_smart_rules_to_custom(db, items):
    """将采纳的智能推荐规则合并写入 SQLite custom_rules 与 config/custom-rules.yaml（替换同域名旧规则）。"""
    raw = db.get_custom_rules()
    lines = raw.splitlines()
    target_map = {str(it["domain"]).lower().strip(): str(it["policy"]).strip() for it in items if it.get("domain") and it.get("policy")}

    kept = []
    for line in lines:
        stripped = line.strip()
        replaced = False
        for dom in target_map:
            if stripped.lower().startswith("- domain-suffix,{},".format(dom)) or stripped.lower().startswith("- domain,{},".format(dom)):
                replaced = True
                break
        if not replaced:
            kept.append(line)

    for dom, pol in target_map.items():
        kept.append("- DOMAIN-SUFFIX,{},{}".format(dom, pol))

    new_raw = "\n".join(kept).strip() + "\n"
    db.set_custom_rules(new_raw)
    os.makedirs(os.path.dirname(CUSTOM_RULES_FILE), exist_ok=True)
    tmp_rules = "{}.tmp.{}".format(CUSTOM_RULES_FILE, os.getpid())
    with open(tmp_rules, "w", encoding="utf-8") as fh:
        fh.write(new_raw)
    os.replace(tmp_rules, CUSTOM_RULES_FILE)
    return new_raw


def sync_dns_export(db):
    """将 SQLite 中的 DNS 与去广告配置原子导出到 runtime/dns.json。"""
    cfg = db.get_dns_config()
    os.makedirs(os.path.dirname(DNS_JSON_FILE), exist_ok=True)
    tmp_path = "{}.tmp.{}".format(DNS_JSON_FILE, os.getpid())
    with open(tmp_path, "w", encoding="utf-8") as fh:
        json.dump(cfg, fh, ensure_ascii=False, indent=2)
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, DNS_JSON_FILE)
    return cfg


def validate_dns_payload(body):
    errors = []
    if "adblock_action" in body and body["adblock_action"] not in ("REJECT", "REJECT-DROP"):
        errors.append("去广告动作必须为 REJECT 或 REJECT-DROP")
    if "adblock_ruleset_url" in body:
        u = str(body.get("adblock_ruleset_url") or "").strip()
        if u and not re.match(r"^https?://\S+$", u):
            errors.append("自定义广告规则集 URL 必须为有效的 http(s):// 地址")
    if "cache_algorithm" in body and body["cache_algorithm"] not in ("arc", "lru"):
        errors.append("DNS 缓存算法必须为 arc 或 lru")
    if "default_nameserver" in body:
        ns_list = body.get("default_nameserver") or []
        if not isinstance(ns_list, list) or len(ns_list) == 0:
            errors.append("default_nameserver 至少需要 1 个引导 DNS IP")
        else:
            for ip in ns_list:
                try:
                    ip_obj = ipaddress.ip_address(str(ip).strip())
                    if ip_obj.is_loopback:
                        errors.append("default_nameserver 不能填写回环地址 {}".format(ip))
                except ValueError:
                    errors.append("default_nameserver 必须为有效 IP: {}".format(ip))
    if "nameserver" in body:
        ns_list = body.get("nameserver") or []
        if not isinstance(ns_list, list) or len(ns_list) == 0:
            errors.append("nameserver 至少需要 1 个上游 DNS")
    if "hosts" in body:
        hosts = body.get("hosts") or []
        if not isinstance(hosts, list):
            errors.append("hosts 必须为数组")
        else:
            for item in hosts:
                dom = str((item or {}).get("domain", "")).strip()
                ip = str((item or {}).get("ip", "")).strip()
                if not dom or "\n" in dom or " " in dom:
                    errors.append("无效的 Hosts 域名: {}".format(dom))
                try:
                    ipaddress.ip_address(ip)
                except ValueError:
                    errors.append("无效的 Hosts IP: {}".format(ip))
    return errors


def test_local_dns_query(domain):
    dom = (domain or "").strip()
    dom = re.sub(r"^https?://", "", dom).split("/", 1)[0].split(":", 1)[0]
    if not dom or not re.match(r"^[A-Za-z0-9._-]+$", dom):
        return {"ok": False, "error": "请输入有效的测试域名", "elapsed_ms": 0}

    t0 = time.monotonic()
    try:
        proc = subprocess.run(
            ["dig", "+short", "+time=3", "+tries=1", "@127.0.0.1", dom, "A"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            universal_newlines=True,
            timeout=5,
        )
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        answers = [line.strip() for line in (proc.stdout or "").splitlines() if line.strip()]
        is_fake_ip = any(a.startswith("198.18.") for a in answers)
        return {
            "ok": proc.returncode == 0 and len(answers) > 0,
            "domain": dom,
            "answers": answers,
            "is_fake_ip": is_fake_ip,
            "elapsed_ms": elapsed_ms,
            "error": "" if answers else ((proc.stderr or "").strip() or "无解析结果或本地 53 端口未响应"),
        }
    except Exception as exc:
        return {"ok": False, "domain": dom, "answers": [], "elapsed_ms": int((time.monotonic() - t0) * 1000), "error": str(exc)}


def infer_node_attributes(node_name):
    """基于节点名称智能识别地区、IP 属性（家宽/原生/机房）、线路等级（专线/中转/直连）与倍率。"""
    n = str(node_name or "")
    region = "其他"
    region_rules = (
        ("🇭🇰 香港", r"(?i)(港|HK|Hong\s?Kong|🇭🇰)"),
        ("🇯🇵 日本", r"(?i)(日|JP|Japan|东京|大阪|Tokyo|Osaka|🇯🇵)"),
        ("🇸🇬 新加坡", r"(?i)(新|SG|Singapore|狮城|🇸🇬)"),
        ("🇺🇸 美国", r"(?i)(美|US|United\s?States|America|洛杉矶|硅谷|圣何塞|纽约|🇺🇸)"),
        ("🇹🇼 台湾", r"(?i)(台|TW|Taiwan|台北|新北|🇹🇼)"),
        ("🇰🇷 韩国", r"(?i)(韩|KR|Korea|首尔|🇰🇷)"),
        ("🇪🇺 欧洲", r"(?i)(英|UK|德|DE|法|FR|荷|NL|欧洲|Europe|London|Frankfurt|🇬🇧|🇩🇪|🇫🇷|🇳🇱)"),
    )
    for label, pat in region_rules:
        if re.search(pat, n):
            region = label
            break

    ip_type = "datacenter"
    if re.search(r"(?i)(家宽|住宅|ISP|Residential|Hinet|HKT|HKBN|Comcast|AT&T|Verizon|双ISP|静态住宅)", n):
        ip_type = "residential"
    elif re.search(r"(?i)(原生|Native|解锁|流媒体|NF|Disney|GPT|AI专用)", n):
        ip_type = "native"

    line_type = "standard"
    if re.search(r"(?i)(IPLC|IEPL|GIA|CN2|专线|内网专线|京德|沪日|深港|沪美)", n):
        line_type = "iplc"
    elif re.search(r"(?i)(BGP|中转|Relay|隧道|优化)", n):
        line_type = "relay"
    elif re.search(r"(?i)(直连|Direct)", n):
        line_type = "direct"

    multiplier = 1.0
    m_mul = re.search(r"(?i)(?:^|[\s\[\(\|_-])(\d+(?:\.\d+)?)\s*[xX×倍]", n)
    if m_mul:
        try:
            multiplier = float(m_mul.group(1))
        except ValueError:
            multiplier = 1.0

    is_info_node = bool(
        re.search(r"(?i)(剩余|流量|过期|到期|官网|重置|通知|群组|Traffic|Reset|Expire|Days\s?Left|Remaining|Website|Channel)", n)
    )
    return {
        "region": region,
        "ip_type": ip_type,
        "line_type": line_type,
        "multiplier": multiplier,
        "is_info_node": is_info_node,
    }


def get_enriched_nodes(db):
    """聚合 mihomo provider 实时节点、延迟、所属机场与 SQLite 节点画像。"""
    env_data = read_env_dict()
    api_port = env_data.get("API_PORT", "9090")
    api_secret = env_data.get("API_SECRET", "")
    subs = {s["slug"]: s["name"] for s in db.list_subscriptions()}
    profiles = db.list_node_profiles()

    resp = fetch_clash_json(api_port, api_secret, "/providers/proxies") or {}
    providers_map = resp.get("providers") or {}

    nodes = []
    for prov_slug, prov_info in providers_map.items():
        if not isinstance(prov_info, dict) or prov_info.get("vehicleType") == "Compatible":
            continue
        airport_name = subs.get(prov_slug, prov_slug)
        for p in prov_info.get("proxies") or []:
            n_name = str(p.get("name", "")).strip()
            if not n_name:
                continue
            inferred = infer_node_attributes(n_name)
            if inferred["is_info_node"]:
                continue
            node_key = "{}::{}".format(prov_slug, n_name)
            prof = profiles.get(node_key) or {}
            history = p.get("history") or []
            delay = int(history[-1].get("delay", 0) or 0) if history else 0

            ip_type = prof.get("ip_type") or inferred["ip_type"]
            if not prof.get("manual_override") and prof.get("is_hosting") is not None:
                ip_type = "datacenter" if prof["is_hosting"] else "residential"

            nodes.append(
                {
                    "node_key": node_key,
                    "provider_slug": prov_slug,
                    "airport_name": airport_name,
                    "name": n_name,
                    "protocol": str(p.get("type", "")).lower(),
                    "region": inferred["region"],
                    "ip_type": ip_type,
                    "line_type": prof.get("line_type") or inferred["line_type"],
                    "multiplier": prof.get("multiplier") if prof.get("multiplier") is not None else inferred["multiplier"],
                    "delay": delay,
                    "alive": bool(p.get("alive", delay > 0)),
                    "exit_ip": prof.get("exit_ip", ""),
                    "isp": prof.get("isp", ""),
                    "asn": prof.get("asn", ""),
                    "is_hosting": prof.get("is_hosting"),
                    "country": prof.get("country", ""),
                    "manual_override": bool(prof.get("manual_override", False)),
                    "unlock": prof.get("unlock") or {},
                    "unlock_checked_at": prof.get("unlock_checked_at", ""),
                }
            )

    nodes.sort(key=lambda x: (x["provider_slug"], 0 if x["delay"] > 0 else 1, x["delay"] or 99999, x["name"]))
    return nodes


def probe_node_ip_quality(db, provider_slug, node_name):
    """临时将 Manual 组指向目标节点，通过 ip-api.com 探测真实出口 IP、ISP 与家宽/机房标记，完成后恢复原选路。"""
    env_data = read_env_dict()
    api_port = env_data.get("API_PORT", "9090")
    api_secret = env_data.get("API_SECRET", "")
    mixed_port = env_data.get("MIXED_PORT", "7890")

    proxy_before = fetch_clash_json(api_port, api_secret, "/proxies/Proxy") or {}
    manual_before = fetch_clash_json(api_port, api_secret, "/proxies/Manual") or {}
    prev_proxy = proxy_before.get("now")
    prev_manual = manual_before.get("now")

    t0 = time.monotonic()
    try:
        fetch_clash_json(api_port, api_secret, "/proxies/Manual", method="PUT", body_obj={"name": node_name})
        fetch_clash_json(api_port, api_secret, "/proxies/Proxy", method="PUT", body_obj={"name": "Manual"})

        cmd = [
            "curl",
            "-fsSL",
            "--connect-timeout",
            "5",
            "--max-time",
            "10",
            "-x",
            "http://127.0.0.1:{}".format(mixed_port),
            "http://ip-api.com/json/?fields=status,message,country,isp,org,as,hosting,proxy,query",
        ]
        proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=12)
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        if proc.returncode != 0:
            return {"ok": False, "elapsed_ms": elapsed_ms, "error": "经节点探测 IP 失败，请确认节点在线"}
        data = json.loads(proc.stdout or "{}")
        if data.get("status") != "success":
            return {"ok": False, "elapsed_ms": elapsed_ms, "error": data.get("message", "IP 探测返回异常")}

        is_hosting = bool(data.get("hosting"))
        ip_type = "datacenter" if is_hosting else "residential"
        node_key = "{}::{}".format(provider_slug, node_name)
        profile = db.upsert_node_profile(
            node_key,
            {
                "provider_slug": provider_slug,
                "node_name": node_name,
                "ip_type": ip_type,
                "exit_ip": data.get("query", ""),
                "isp": data.get("isp") or data.get("org") or "",
                "asn": data.get("as", ""),
                "is_hosting": is_hosting,
                "country": data.get("country", ""),
            },
        )
        return {"ok": True, "elapsed_ms": elapsed_ms, "profile": profile, "raw": data}
    except Exception as exc:
        return {"ok": False, "elapsed_ms": int((time.monotonic() - t0) * 1000), "error": str(exc)}
    finally:
        if prev_manual:
            fetch_clash_json(api_port, api_secret, "/proxies/Manual", method="PUT", body_obj={"name": prev_manual})
        if prev_proxy:
            fetch_clash_json(api_port, api_secret, "/proxies/Proxy", method="PUT", body_obj={"name": prev_proxy})


def sync_routing_export(db):
    """将 SQLite 中的区域转发组与服务分流规则原子导出到 runtime/routing.json。"""
    payload = {
        "regions": db.list_region_groups(),
        "services": db.list_service_routes(),
    }
    os.makedirs(os.path.dirname(ROUTING_JSON_FILE), exist_ok=True)
    tmp_path = "{}.tmp.{}".format(ROUTING_JSON_FILE, os.getpid())
    with open(tmp_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2)
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, ROUTING_JSON_FILE)
    return payload


def validate_region_payload(body, partial=False):
    errors = []
    if not partial or "name" in body:
        name = str(body.get("name", "")).strip()
        if not name or len(name) > 40 or "\n" in name or "\r" in name or '"' in name:
            errors.append("区域组名称不能为空、不能超过 40 字符且不能含双引号/换行")
    if "strategy" in body:
        if str(body.get("strategy", "")).strip() not in ("url-test", "fallback", "load-balance", "select"):
            errors.append("转发方式必须为 url-test / fallback / load-balance / select")
    if "filter_regex" in body:
        rx = str(body.get("filter_regex", "")).strip()
        if rx:
            try:
                re.compile(rx)
            except re.error as exc:
                errors.append("节点过滤正则语法错误: {}".format(exc))
    return errors


def sync_subscriptions_export(db, sync_env=True):
    """将 SQLite 中的多机场列表原子导出到 runtime/subscriptions.json，并同步主备占位到 .env。"""
    subs = db.list_subscriptions()
    os.makedirs(os.path.dirname(SUBSCRIPTIONS_JSON_FILE), exist_ok=True)
    tmp_path = "{}.tmp.{}".format(SUBSCRIPTIONS_JSON_FILE, os.getpid())
    with open(tmp_path, "w", encoding="utf-8") as fh:
        json.dump(subs, fh, ensure_ascii=False, indent=2)
    os.chmod(tmp_path, 0o600)
    os.replace(tmp_path, SUBSCRIPTIONS_JSON_FILE)

    if sync_env:
        enabled = [s for s in subs if s.get("enabled")]
        primary_url = enabled[0]["url"] if len(enabled) >= 1 else ""
        backup_url = enabled[1]["url"] if len(enabled) >= 2 else ""
        db.set_settings({"SUB_URL_PRIMARY": primary_url, "SUB_URL_BACKUP": backup_url})
        write_env_updates({"SUB_URL_PRIMARY": primary_url, "SUB_URL_BACKUP": backup_url})
    return subs


def validate_subscription_payload(body, partial=False):
    errors = []
    if not partial or "name" in body:
        name = str(body.get("name", "")).strip()
        if not name:
            errors.append("机场名称不能为空")
        elif len(name) > 40 or "\n" in name or "\r" in name:
            errors.append("机场名称不能超过 40 个字符且不能含换行")
    if not partial or "url" in body:
        url = str(body.get("url", "")).strip()
        if not re.match(r"^https?://\S+$", url):
            errors.append("订阅链接必须为有效的 http(s):// 地址")
    if "fetch_mode" in body:
        fm = str(body.get("fetch_mode", "auto")).strip()
        if fm not in ("auto", "direct", "proxy"):
            errors.append("拉取模式必须为 auto / direct / proxy")
    if "priority" in body:
        try:
            int(body.get("priority"))
        except (TypeError, ValueError):
            errors.append("优先级必须为整数")
    return errors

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
    "GITHUB_TOKEN",
    "AUTO_UPDATE_ENABLE",
    "NOTIFY_TYPE",
    "TG_BOT_TOKEN",
    "TG_CHAT_ID",
    "BARK_URL",
    "WEBHOOK_URL",
)

VALID_RULE_TYPES = {
    "DOMAIN",
    "DOMAIN-SUFFIX",
    "DOMAIN-KEYWORD",
    "DOMAIN-REGEX",
    "GEOSITE",
    "IP-CIDR",
    "IP-CIDR6",
    "SRC-IP-CIDR",
    "GEOIP",
    "DST-PORT",
    "SRC-PORT",
    "PROCESS-NAME",
    "RULE-SET",
    "MATCH",
}

CANONICAL_POLICIES = {
    "direct": "DIRECT",
    "proxy": "Proxy",
    "ai": "AI",
    "reject": "REJECT",
    "reject-drop": "REJECT-DROP",
    "auto-primary": "Auto-Primary",
    "auto-backup": "Auto-Backup",
    "manual": "Manual",
}


def _sanitize_airport_group_name(raw, fallback):
    cleaned = re.sub(r'["\'\\\[\],:\r\n]', "", str(raw or "")).strip()
    return "Auto-{}".format(cleaned if cleaned else fallback)


def _svc_display_name(slug, name):
    if slug == "ai":
        return "AI"
    return name or slug


def get_available_policies(db):
    """汇总当前所有可用的出站策略组（基础策略 + 区域策略组 + 机场自动组 + 业务服务组）。"""
    builtin = [
        {"value": "DIRECT", "label": "DIRECT（直连放行）", "category": "builtin"},
        {"value": "Proxy", "label": "Proxy（默认主代理）", "category": "builtin"},
        {"value": "REJECT", "label": "REJECT（拦截屏蔽）", "category": "builtin"},
        {"value": "REJECT-DROP", "label": "REJECT-DROP（静默丢弃）", "category": "builtin"},
        {"value": "Manual", "label": "Manual（手动选节点）", "category": "builtin"},
    ]

    regions = []
    for r in db.list_region_groups():
        if not r.get("enabled"):
            continue
        rname = (r.get("name") or "").strip()
        if rname:
            regions.append({
                "value": rname,
                "label": "{}（{}）".format(rname, r.get("strategy") or "url-test"),
                "category": "region",
            })

    airports = []
    seen_ag = set()
    for s in db.list_subscriptions():
        if not s.get("enabled"):
            continue
        gname = _sanitize_airport_group_name(s.get("name"), s.get("slug"))
        if gname in seen_ag:
            gname = "{}-{}".format(gname, s.get("slug"))
        seen_ag.add(gname)
        airports.append({
            "value": gname,
            "label": "{}（机场自动组）".format(gname),
            "category": "airport",
        })

    services = []
    for svc in db.list_service_routes():
        if not svc.get("enabled"):
            continue
        sname = _svc_display_name(svc.get("slug", ""), svc.get("name", ""))
        if sname:
            services.append({
                "value": sname,
                "label": "{}（服务分流组 → {}）".format(sname, svc.get("target") or "Proxy"),
                "category": "service",
            })
    if not any(x["value"] == "AI" for x in services):
        services.insert(0, {"value": "AI", "label": "AI（AI 专用策略组）", "category": "service"})

    groups = [
        {"label": "基础策略", "key": "builtin", "options": builtin},
    ]
    if regions:
        groups.append({"label": "区域转发组（如 HK / JP / US）", "key": "region", "options": regions})
    if airports:
        groups.append({"label": "机场自动组", "key": "airport", "options": airports})
    if services:
        groups.append({"label": "业务服务组", "key": "service", "options": services})

    valid_names = []
    seen = set()
    for g in groups:
        for opt in g["options"]:
            if opt["value"] not in seen:
                seen.add(opt["value"])
                valid_names.append(opt["value"])

    return {"groups": groups, "valid_names": valid_names}

IP_RULE_TYPES = {"IP-CIDR", "IP-CIDR6", "GEOIP"}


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
        "GITHUB_TOKEN": "",
        "AUTO_UPDATE_ENABLE": "false",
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


def _format_env_value(val):
    val = str(val)
    if val == "":
        return ""
    if re.search(r"""[&;|`$()<>?*\[\]#\s"'\\]""", val):
        return "'" + val.replace("'", "'\\''") + "'"
    return val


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
                new_lines.append("{}={}".format(k, _format_env_value(remaining.pop(k))))
                continue
        new_lines.append(line)

    for k, v in remaining.items():
        new_lines.append("{}={}".format(k, _format_env_value(v)))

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


def parse_subscription_content(text):
    """轻量解析 Clash/mihomo 订阅 YAML，提取节点数量、协议分布与前 10 个节点示例。"""
    if re.search(r"<html|<!doctype\s+html", text, re.IGNORECASE):
        return {"is_valid": False, "error": "返回内容为 HTML 网页（可能链接已失效或触发防爬验证）"}

    node_types = {}
    sample_nodes = []
    node_count = 0

    # 匹配单行 flow 格式: - { name: "xxx", type: ss, ... }
    flow_pattern = re.compile(r"^\s*-\s*\{(.+)\}\s*$")
    name_inline_re = re.compile(r"""(?:^|,)\s*name\s*:\s*(['"]?)(.+?)\1(?:\s*,|\s*$)""")
    type_inline_re = re.compile(r"""(?:^|,)\s*type\s*:\s*(['"]?)([A-Za-z0-9_-]+)\1(?:\s*,|\s*$)""")

    # 匹配多行 block 格式:
    # - name: xxx
    #   type: ss
    in_proxies = False
    cur_name = None
    cur_type = None

    def flush_block():
        nonlocal node_count, cur_name, cur_type
        if cur_name or cur_type:
            node_count += 1
            t = (cur_type or "unknown").lower()
            node_types[t] = node_types.get(t, 0) + 1
            if cur_name and len(sample_nodes) < 12:
                sample_nodes.append(cur_name)
        cur_name = None
        cur_type = None

    for raw_line in text.splitlines():
        line = raw_line.rstrip()
        if re.match(r"^proxies\s*:\s*$", line):
            in_proxies = True
            continue
        if in_proxies and re.match(r"^[A-Za-z0-9_-]+\s*:", line) and not line.startswith(" "):
            flush_block()
            in_proxies = False
            continue
        if not in_proxies:
            continue

        m_flow = flow_pattern.match(line)
        if m_flow:
            flush_block()
            inner = m_flow.group(1)
            nm = name_inline_re.search(inner)
            tm = type_inline_re.search(inner)
            node_count += 1
            t = (tm.group(2) if tm else "unknown").lower()
            node_types[t] = node_types.get(t, 0) + 1
            if nm and len(sample_nodes) < 12:
                sample_nodes.append(nm.group(2).strip())
            continue

        m_item_start = re.match(r"^\s*-\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$", line)
        if m_item_start:
            flush_block()
            k, v = m_item_start.group(1).strip(), m_item_start.group(2).strip().strip("\"'")
            if k == "name":
                cur_name = v
            elif k == "type":
                cur_type = v
            continue

        m_kv = re.match(r"^\s+([A-Za-z0-9_-]+)\s*:\s*(.*)$", line)
        if m_kv and (cur_name is not None or cur_type is not None):
            k, v = m_kv.group(1).strip(), m_kv.group(2).strip().strip("\"'")
            if k == "name" and not cur_name:
                cur_name = v
            elif k == "type" and not cur_type:
                cur_type = v

    flush_block()

    if node_count == 0:
        return {
            "is_valid": False,
            "error": "未解析到有效的 Clash/mihomo proxies 节点（请确认订阅为 Clash 格式而非 Base64 节点列表）",
            "node_count": 0,
            "node_types": {},
            "sample_nodes": [],
        }

    return {
        "is_valid": True,
        "node_count": node_count,
        "node_types": node_types,
        "sample_nodes": sample_nodes,
    }


def parse_userinfo_header(header_text):
    """解析机场订阅响应头中的 Subscription-Userinfo。"""
    m = re.search(r"(?im)^subscription-userinfo\s*:\s*(.+)$", header_text)
    if not m:
        return None
    info = {}
    for part in m.group(1).split(";"):
        part = part.strip()
        if "=" in part:
            k, v = part.split("=", 1)
            k = k.strip().lower()
            v = v.strip()
            if v.isdigit():
                info[k] = int(v)
    return info or None


def test_subscription_url(url, fetch_mode="auto", fetch_proxy="", mixed_port="7890"):
    if not re.match(r"^https?://\S+$", url or ""):
        return {"ok": False, "error": "订阅链接必须为有效的 http(s):// 地址", "elapsed_ms": 0}

    proxy_candidate = fetch_proxy.strip()
    if not proxy_candidate and mixed_port:
        proxy_candidate = "http://127.0.0.1:{}".format(mixed_port)

    attempts = []
    if fetch_mode == "direct":
        attempts.append(("direct", ""))
    elif fetch_mode == "proxy":
        if not proxy_candidate:
            return {"ok": False, "error": "proxy 模式下未配置可用代理", "elapsed_ms": 0}
        attempts.append(("proxy", proxy_candidate))
    else:
        attempts.append(("direct", ""))
        if proxy_candidate:
            attempts.append(("proxy", proxy_candidate))

    last_err = "请求失败"
    t_total = time.monotonic()

    for via, proxy_arg in attempts:
        t0 = time.monotonic()
        with tempfile.NamedTemporaryFile(delete=False) as hdr_f, tempfile.NamedTemporaryFile(delete=False) as body_f:
            hdr_path, body_path = hdr_f.name, body_f.name
        try:
            cmd = [
                "curl",
                "-sSL",
                "--connect-timeout",
                "8",
                "--max-time",
                "25",
                "-A",
                "clash-verge/v2.0.0",
                "-D",
                hdr_path,
                "-o",
                body_path,
                "-w",
                "%{http_code}",
            ]
            if proxy_arg:
                cmd.extend(["-x", proxy_arg])
            cmd.append(url)

            proc = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=30)
            elapsed_ms = int((time.monotonic() - t0) * 1000)
            http_code = (proc.stdout or "").strip() or "000"

            if proc.returncode != 0 or not re.match(r"^2\d\d$", http_code):
                last_err = "通过 {} 请求失败 (HTTP {}, {})".format(via, http_code, (proc.stderr or "").strip()[:120])
                continue

            with open(body_path, "rb") as bf:
                raw_bytes = bf.read()
            with open(hdr_path, "r", encoding="utf-8", errors="replace") as hf:
                hdr_text = hf.read()

            text = raw_bytes.decode("utf-8", errors="replace")
            parsed = parse_subscription_content(text)
            userinfo = parse_userinfo_header(hdr_text)

            return {
                "ok": bool(parsed.get("is_valid")),
                "via": via,
                "http_code": http_code,
                "elapsed_ms": elapsed_ms,
                "size_bytes": len(raw_bytes),
                "node_count": parsed.get("node_count", 0),
                "node_types": parsed.get("node_types", {}),
                "sample_nodes": parsed.get("sample_nodes", []),
                "userinfo": userinfo,
                "error": parsed.get("error", "") if not parsed.get("is_valid") else "",
            }
        except Exception as exc:
            last_err = "通过 {} 请求异常: {}".format(via, exc)
        finally:
            for p in (hdr_path, body_path):
                try:
                    os.unlink(p)
                except OSError:
                    pass

    return {
        "ok": False,
        "error": last_err,
        "elapsed_ms": int((time.monotonic() - t_total) * 1000),
    }


def validate_and_fix_rules(raw_text, extra_valid_policies=None):
    """解析、校验并一键修复 custom-rules.yaml 规则。"""
    extra_map = {}
    for p in (extra_valid_policies or []):
        ps = str(p or "").strip()
        if ps:
            extra_map[ps.lower()] = ps
    issues = []
    parsed_rules = []
    fixed_lines = []
    seen_rules = set()

    for idx, orig_line in enumerate(raw_text.splitlines(), start=1):
        line = orig_line.rstrip("\r")
        stripped = line.strip()

        if not stripped or stripped.startswith("#"):
            fixed_lines.append(line)
            continue

        working = stripped
        line_fixed = False

        if "，" in working:
            working = working.replace("，", ",")
            issues.append({
                "line": idx,
                "severity": "warning",
                "message": "包含中文全角逗号，已自动替换为半角逗号",
                "original": orig_line,
            })
            line_fixed = True

        if not working.startswith("- "):
            if working.startswith("-"):
                working = "- " + working[1:].lstrip()
            else:
                working = "- " + working
            issues.append({
                "line": idx,
                "severity": "warning",
                "message": "缺少标准 '- ' 前缀，已自动补全",
                "original": orig_line,
            })
            line_fixed = True

        body = working[2:].strip()
        parts = [p.strip() for p in body.split(",")]
        if len(parts) < 2:
            issues.append({
                "line": idx,
                "severity": "error",
                "message": "规则字段不足（至少需要 类型,值,策略）",
                "original": orig_line,
            })
            fixed_lines.append(orig_line)
            continue

        rtype_raw = parts[0]
        rtype = rtype_raw.upper()
        if rtype != rtype_raw:
            issues.append({
                "line": idx,
                "severity": "warning",
                "message": "规则类型 '{}' 已规范为大写 '{}'".format(rtype_raw, rtype),
                "original": orig_line,
            })
            line_fixed = True

        if rtype not in VALID_RULE_TYPES:
            issues.append({
                "line": idx,
                "severity": "error",
                "message": "不支持的规则类型: {}".format(rtype),
                "original": orig_line,
            })
            fixed_lines.append(orig_line)
            continue

        if rtype == "MATCH":
            value = ""
            policy_raw = parts[1]
            extra = ""
        else:
            if len(parts) < 3:
                issues.append({
                    "line": idx,
                    "severity": "error",
                    "message": "{} 规则必须包含 3 段：类型,匹配值,策略".format(rtype),
                    "original": orig_line,
                })
                fixed_lines.append(orig_line)
                continue
            value = parts[1]
            policy_raw = parts[2]
            extra = ",".join(parts[3:]) if len(parts) > 3 else ""

            if not value:
                issues.append({
                    "line": idx,
                    "severity": "error",
                    "message": "匹配值不能为空",
                    "original": orig_line,
                })
                fixed_lines.append(orig_line)
                continue

            if rtype in ("IP-CIDR", "IP-CIDR6", "SRC-IP-CIDR"):
                if "/" not in value:
                    try:
                        ip_obj = ipaddress.ip_address(value)
                        suffix = "/32" if ip_obj.version == 4 else "/128"
                        value = value + suffix
                        issues.append({
                            "line": idx,
                            "severity": "warning",
                            "message": "IP 规则缺少掩码，已自动补全为 {}".format(value),
                            "original": orig_line,
                        })
                        line_fixed = True
                    except ValueError:
                        issues.append({
                            "line": idx,
                            "severity": "error",
                            "message": "无效的 IP/CIDR 格式: {}".format(value),
                            "original": orig_line,
                        })
                        fixed_lines.append(orig_line)
                        continue
                else:
                    try:
                        ipaddress.ip_network(value, strict=False)
                    except ValueError:
                        issues.append({
                            "line": idx,
                            "severity": "error",
                            "message": "无效的 IP/CIDR 格式: {}".format(value),
                            "original": orig_line,
                        })
                        fixed_lines.append(orig_line)
                        continue

            if rtype in IP_RULE_TYPES and "no-resolve" not in extra.lower():
                extra = "no-resolve" if not extra else (extra + ",no-resolve")
                issues.append({
                    "line": idx,
                    "severity": "info",
                    "message": "IP 规则建议附加 no-resolve 以避免触发多余 DNS 解析，已自动补充",
                    "original": orig_line,
                })
                line_fixed = True

        if policy_raw.lower() in CANONICAL_POLICIES:
            policy = CANONICAL_POLICIES[policy_raw.lower()]
        elif policy_raw.lower() in extra_map:
            policy = extra_map[policy_raw.lower()]
        else:
            policy = policy_raw

        if policy != policy_raw:
            issues.append({
                "line": idx,
                "severity": "warning",
                "message": "策略 '{}' 已规范为 '{}'".format(policy_raw, policy),
                "original": orig_line,
            })
            line_fixed = True
        elif policy_raw.lower() not in CANONICAL_POLICIES and policy_raw.lower() not in extra_map:
            issues.append({
                "line": idx,
                "severity": "warning",
                "message": "策略 '{}' 未在当前已启用的基础/区域/机场/服务策略组中找到".format(policy_raw),
                "original": orig_line,
            })

        if rtype == "MATCH":
            canonical = "- {},{}".format(rtype, policy)
        elif extra:
            canonical = "- {},{},{},{}".format(rtype, value, policy, extra)
        else:
            canonical = "- {},{},{}".format(rtype, value, policy)

        if canonical in seen_rules:
            issues.append({
                "line": idx,
                "severity": "warning",
                "message": "检测到重复规则，修复时已自动去重",
                "original": orig_line,
            })
            continue
        seen_rules.add(canonical)

        fixed_lines.append(canonical)
        parsed_rules.append({
            "line": idx,
            "type": rtype,
            "value": value,
            "policy": policy,
            "extra": extra,
            "canonical": canonical,
            "fixed": line_fixed,
        })

    has_errors = any(item["severity"] == "error" for item in issues)
    return {
        "valid": not has_errors,
        "issue_count": len(issues),
        "error_count": sum(1 for item in issues if item["severity"] == "error"),
        "warning_count": sum(1 for item in issues if item["severity"] in ("warning", "info")),
        "issues": issues,
        "parsed_rules": parsed_rules,
        "fixed_raw": "\n".join(fixed_lines) + ("\n" if raw_text.endswith("\n") or fixed_lines else ""),
    }


def preview_rule_match(target, raw_text):
    """简易规则匹配预览：模拟 mihomo 规则优先级（自定义规则 -> 内置规则集）。"""
    target = (target or "").strip().lower()
    if not target:
        return {"ok": False, "error": "请输入要预览测试的域名或 IP"}

    # 剥离可能带入的协议和路径
    target = re.sub(r"^https?://", "", target)
    target = target.split("/", 1)[0].split(":", 1)[0]

    is_ip = False
    ip_obj = None
    try:
        ip_obj = ipaddress.ip_address(target)
        is_ip = True
    except ValueError:
        pass

    validated = validate_and_fix_rules(raw_text or "")
    for rule in validated["parsed_rules"]:
        rtype = rule["type"]
        val = rule["value"].lower()
        policy = rule["policy"]
        matched = False

        if not is_ip:
            if rtype == "DOMAIN" and target == val:
                matched = True
            elif rtype == "DOMAIN-SUFFIX" and (target == val or target.endswith("." + val)):
                matched = True
            elif rtype == "DOMAIN-KEYWORD" and val in target:
                matched = True
            elif rtype == "DOMAIN-REGEX":
                try:
                    if re.search(rule["value"], target, re.IGNORECASE):
                        matched = True
                except re.error:
                    pass
        else:
            if rtype in ("IP-CIDR", "IP-CIDR6", "SRC-IP-CIDR"):
                try:
                    net = ipaddress.ip_network(rule["value"], strict=False)
                    if ip_obj in net:
                        matched = True
                except ValueError:
                    pass

        if matched:
            return {
                "ok": True,
                "target": target,
                "source": "custom",
                "matched_rule": rule["canonical"],
                "policy": policy,
                "explanation": "命中第 {} 行自定义规则（最高优先级），流量将走 {}。".format(rule["line"], policy),
            }

    # 内置规则链近似模拟
    if not is_ip:
        if target == "cp.cloudflare.com":
            return {
                "ok": True,
                "target": target,
                "source": "builtin",
                "matched_rule": "- DOMAIN,cp.cloudflare.com,Proxy",
                "policy": "Proxy",
                "explanation": "命中内置健康拨测规则，强制走 Proxy。",
            }
        if target.endswith((".lan", ".local", ".localdomain", ".home.arpa")) or target == "localhost":
            return {
                "ok": True,
                "target": target,
                "source": "builtin",
                "matched_rule": "- RULE-SET,private,DIRECT",
                "policy": "DIRECT",
                "explanation": "命中内置私有/内网域名规则集，直连放行。",
            }
        ai_domains = ("openai.com", "chatgpt.com", "claude.ai", "anthropic.com", "gemini.google.com", "perplexity.ai")
        if any(target == d or target.endswith("." + d) for d in ai_domains):
            return {
                "ok": True,
                "target": target,
                "source": "builtin",
                "matched_rule": "- RULE-SET,ai,AI",
                "policy": "AI",
                "explanation": "命中内置 AI 规则集，流量分流至 AI 专用策略组。",
            }
        cn_hints = (".cn", "qq.com", "weixin.qq.com", "baidu.com", "taobao.com", "tmall.com", "jd.com", "bilibili.com", "aliyun.com", "zhihu.com")
        if any(target == d or target.endswith("." + d) or (d.startswith(".") and target.endswith(d)) for d in cn_hints):
            return {
                "ok": True,
                "target": target,
                "source": "builtin",
                "matched_rule": "- RULE-SET,cn,DIRECT",
                "policy": "DIRECT",
                "explanation": "命中内置中国大陆域名规则集，直连访问。",
            }
        pt_bt_domains = (
            "router.bittorrent.com",
            "router.utorrent.com",
            "dht.transmissionbt.com",
            "dht.aelitis.com",
            "dht.libtorrent.org",
        )
        if any(target == d or target.endswith("." + d) for d in pt_bt_domains):
            return {
                "ok": True,
                "target": target,
                "source": "builtin",
                "matched_rule": "- DOMAIN-SUFFIX,{},DIRECT".format(target),
                "policy": "DIRECT",
                "explanation": "命中内置 PT/BT DHT 兜底直连规则，避免 P2P 流量误走机场。",
            }
        for kw in ("announce", "torrent", "tracker"):
            if kw in target:
                return {
                    "ok": True,
                    "target": target,
                    "source": "builtin",
                    "matched_rule": "- DOMAIN-KEYWORD,{},DIRECT".format(kw),
                    "policy": "DIRECT",
                    "explanation": "命中内置 PT/BT 兜底直连规则，避免 Tracker/BT 流量误走机场。",
                }
    else:
        if ip_obj.is_private or ip_obj.is_loopback or ip_obj.is_link_local:
            return {
                "ok": True,
                "target": target,
                "source": "builtin",
                "matched_rule": "- RULE-SET,private-ip,DIRECT,no-resolve",
                "policy": "DIRECT",
                "explanation": "命中内置私网/回环 IP 规则集，直连放行。",
            }

    return {
        "ok": True,
        "target": target,
        "source": "builtin",
        "matched_rule": "- MATCH,Proxy",
        "policy": "Proxy",
        "explanation": "未命中自定义规则与国内/私网规则，由兜底规则 MATCH 转发至 Proxy 策略组。",
    }


def read_version():
    if os.path.isfile(VERSION_FILE):
        with open(VERSION_FILE, "r", encoding="utf-8") as fh:
            return fh.read().strip() or "0.0.0"
    return "0.0.0"


def run_script(args, timeout=180):
    env = os.environ.copy()
    env["SLIPSTREAM_ROOT"] = ROOT_DIR
    t0 = time.monotonic()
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
        return proc.returncode, proc.stdout, int((time.monotonic() - t0) * 1000)
    except subprocess.TimeoutExpired as exc:
        out = exc.stdout or ""
        return 124, out + "\n[ERROR] 执行超时 ({}s)".format(timeout), int((time.monotonic() - t0) * 1000)
    except Exception as exc:
        return 1, "[ERROR] 执行失败: {}".format(exc), int((time.monotonic() - t0) * 1000)


def fetch_clash_json(api_port, api_secret, path, method="GET", body_obj=None, timeout=3):
    url = "http://127.0.0.1:{}{}".format(api_port, path)
    data = None
    if body_obj is not None:
        data = json.dumps(body_obj).encode("utf-8")
    req = urllib.request.Request(url, data=data, method=method)
    if api_secret:
        req.add_header("Authorization", "Bearer {}".format(api_secret))
    if data is not None:
        req.add_header("Content-Type", "application/json")
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read().decode("utf-8")
            return json.loads(raw) if raw.strip() else {"ok": True}
    except Exception:
        return None


def inspect_containers_batch(names):
    """一次 docker inspect 批量查询多个容器状态，避免多次子进程开销。"""
    result = {n: {"status": "unknown", "health": "n/a"} for n in names}
    try:
        proc = subprocess.run(
            [
                "docker",
                "inspect",
                "-f",
                "{{.Name}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}",
            ]
            + list(names),
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            universal_newlines=True,
            timeout=3,
        )
        for line in (proc.stdout or "").splitlines():
            parts = line.strip().split("|")
            if len(parts) == 3:
                cname = parts[0].lstrip("/")
                if cname in result:
                    result[cname] = {"status": parts[1], "health": parts[2]}
    except Exception:
        pass
    return result


def run_connectivity_probe(mixed_port):
    """即时并发探测本地 DNS 与海外代理出站延迟。"""
    dns_res = test_local_dns_query("qq.com")
    t0 = time.monotonic()
    proxy_ok = False
    http_code = "000"
    try:
        proc = subprocess.run(
            [
                "curl",
                "-sS",
                "--connect-timeout",
                "3",
                "--max-time",
                "6",
                "-x",
                "http://127.0.0.1:{}".format(mixed_port),
                "-o",
                "/dev/null",
                "-w",
                "%{http_code}",
                "http://cp.cloudflare.com/generate_204",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            universal_newlines=True,
            timeout=8,
        )
        http_code = (proc.stdout or "").strip() or "000"
        proxy_ok = http_code == "204"
    except Exception:
        pass
    proxy_ms = int((time.monotonic() - t0) * 1000)
    return {
        "dns": dns_res,
        "proxy": {"ok": proxy_ok, "http_code": http_code, "elapsed_ms": proxy_ms},
    }


def delete_clash_connection(api_port, api_secret, conn_id):
    url = "http://127.0.0.1:{}/connections/{}".format(api_port, urllib.parse.quote(conn_id, safe=""))
    req = urllib.request.Request(url, method="DELETE")
    if api_secret:
        req.add_header("Authorization", "Bearer {}".format(api_secret))
    try:
        with urllib.request.urlopen(req, timeout=2) as resp:
            return 200 <= resp.status < 300
    except Exception:
        return False


def poll_mihomo_connections_once():
    """从 mihomo /connections 抓取当前连接快照并写入 SQLite proxy_records。"""
    try:
        env_data = read_env_dict()
        api_port = env_data.get("API_PORT", "9090")
        api_secret = env_data.get("API_SECRET", "")
        data = fetch_clash_json(api_port, api_secret, "/connections")
        if data is not None and isinstance(data.get("connections"), list):
            db = get_db()
            db.sync_connections(data["connections"])
            return True
    except Exception:
        pass
    return False


def _start_connection_collector(interval=3):
    def _loop():
        tick = 0
        while True:
            poll_mihomo_connections_once()
            tick += 1
            if tick % 20 == 0:
                try:
                    run_sentinel_scan(get_db())
                except Exception:
                    pass
            time.sleep(interval)

    t = threading.Thread(target=_loop, name="slipstream-conn-collector", daemon=True)
    t.start()
    return t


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
        {
            "index": idx + 1,
            "name": item[1],
            "size": item[2],
            "mtime": time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(item[0])),
        }
        for idx, item in enumerate(files)
    ]


class ThreadingHTTPServer(ThreadingMixIn, HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class AdminHandler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write("[slipstream-admin] {} - {}\n".format(self.address_string(), fmt % args))

    def _accepts_gzip(self):
        return "gzip" in (self.headers.get("Accept-Encoding") or "").lower()

    def _send_json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        use_gzip = len(body) > 1024 and self._accepts_gzip()
        if use_gzip:
            body = gzip.compress(body, compresslevel=5)
        self.send_response(code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _send_static_file(self, file_path):
        mime, _ = mimetypes.guess_type(file_path)
        if not mime:
            mime = "application/octet-stream"
        is_text = mime.startswith("text/") or mime in ("application/javascript", "application/json", "image/svg+xml")
        if is_text:
            mime += "; charset=utf-8"
        with open(file_path, "rb") as fh:
            content = fh.read()
        use_gzip = is_text and len(content) > 1024 and self._accepts_gzip()
        if use_gzip:
            content = gzip.compress(content, compresslevel=5)
        self.send_response(200)
        self.send_header("Content-Type", mime)
        if use_gzip:
            self.send_header("Content-Encoding", "gzip")
            self.send_header("Vary", "Accept-Encoding")
        self.send_header("Content-Length", str(len(content)))
        if "/assets/" in file_path:
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")
        else:
            self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(content)

    def _read_json_body(self):
        length = int(self.headers.get("Content-Length", "0") or "0")
        if length <= 0:
            return {}
        if length > 2 * 1024 * 1024:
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

        if not path.startswith("/api/"):
            # 优先从 webui/dist/ 提供 Ant Design 构建产物，其次降级到 webui/index.html
            if os.path.isdir(DIST_DIR):
                rel = path.lstrip("/") or "index.html"
                candidate = os.path.realpath(os.path.join(DIST_DIR, rel))
                dist_real = os.path.realpath(DIST_DIR)
                if candidate.startswith(dist_real + os.sep) and os.path.isfile(candidate):
                    self._send_static_file(candidate)
                    return
                dist_index = os.path.join(DIST_DIR, "index.html")
                if os.path.isfile(dist_index):
                    self._send_static_file(dist_index)
                    return

            if path in ("/", "/index.html") and os.path.isfile(FALLBACK_INDEX_HTML):
                self._send_static_file(FALLBACK_INDEX_HTML)
                return

            self._send_json(404, {"error": "Not found"})
            return

        if not self._check_auth():
            return

        if path == "/api/auth/check":
            self._send_json(200, {"ok": True})
            return

        if path == "/api/status":
            db = get_db()
            env_data = read_env_dict()
            db_settings = db.get_settings()
            api_port = env_data.get("API_PORT", "9090")
            api_secret = env_data.get("API_SECRET", "")
            ver_obj = fetch_clash_json(api_port, api_secret, "/version") or {}
            all_proxies_resp = fetch_clash_json(api_port, api_secret, "/proxies") or {}
            all_proxies = all_proxies_resp.get("proxies") or {}
            groups = {}
            group_details = {}
            for grp_name, info in all_proxies.items():
                if not isinstance(info, dict):
                    continue
                if info.get("type") in ("Selector", "URLTest", "Fallback", "LoadBalance") and "now" in info:
                    if grp_name in ("Proxy", "AI", "YouTube", "Netflix", "Telegram", "GitHub", "Google", "Apple") or grp_name.startswith("Auto-"):
                        groups[grp_name] = info["now"]
                        group_details[grp_name] = {
                            "type": info.get("type"),
                            "now": info.get("now"),
                            "all": info.get("all") or [],
                        }

            subs = db.list_subscriptions()
            enabled_subs = [s for s in subs if s.get("enabled")]
            containers = inspect_containers_batch(["slipstream-core", "slipstream-ui"])
            self._send_json(
                200,
                {
                    "version": read_version(),
                    "storage": "sqlite",
                    "mihomo_version": ver_obj.get("version", "offline"),
                    "mihomo_image": env_data.get("MIHOMO_IMAGE", ""),
                    "webui_port": env_data.get("WEBUI_PORT", "8080"),
                    "api_port": api_port,
                    "admin_port": env_data.get("ADMIN_PORT", "8081"),
                    "subscription_configured": len(enabled_subs) > 0,
                    "subscription_count": len(enabled_subs),
                    "subscription_total": len(subs),
                    "containers": containers,
                    "groups": groups,
                    "group_details": group_details,
                    "health_state": read_health_state(),
                    "update_status": read_update_status(),
                    "backups": list_backups(),
                    "subscription_tests": db.list_subscription_tests(10),
                    "audit_logs": db.list_audit_logs(15),
                },
            )
            return

        if path == "/api/subscriptions":
            db = get_db()
            self._send_json(200, {"subscriptions": db.list_subscriptions()})
            return

        if path == "/api/routing":
            db = get_db()
            self._send_json(
                200,
                {
                    "regions": db.list_region_groups(),
                    "services": db.list_service_routes(),
                    "subscriptions": db.list_subscriptions(),
                },
            )
            return

        if path == "/api/dns":
            db = get_db()
            self._send_json(200, {"dns": db.get_dns_config()})
            return

        if path == "/api/nodes":
            db = get_db()
            nodes = get_enriched_nodes(db)
            self._send_json(200, {"nodes": nodes, "total": len(nodes)})
            return

        if path == "/api/analytics":
            poll_mihomo_connections_once()
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            try:
                hours = max(0, int(qs.get("hours", ["24"])[0]))
            except ValueError:
                hours = 24
            db = get_db()
            self._send_json(200, db.get_traffic_analytics(hours=hours))
            return

        if path == "/api/devices":
            db = get_db()
            arp_map = read_arp_mac_map()
            devs = db.list_devices()
            for d in devs:
                if not d.get("mac") and d["ip"] in arp_map:
                    d["mac"] = arp_map[d["ip"]]
            self._send_json(200, {"devices": devs})
            return

        if path == "/api/sentinel":
            db = get_db()
            events = db.list_sentinel_events(50)
            unread = sum(1 for e in events if not e.get("acknowledged"))
            self._send_json(200, {"config": db.get_sentinel_config(), "events": events, "unread_count": unread})
            return

        if path == "/api/tailscale/status":
            rc, out, _ = run_script([os.path.join(ROOT_DIR, "scripts", "tailscale-setup.sh"), "status"], timeout=15)
            try:
                data = json.loads(out)
            except Exception:
                data = {"installed": False, "running": False, "backend_state": "Error", "error": out}
            self._send_json(200, data)
            return

        if path == "/api/smart/overview":
            db = get_db()
            custom_raw = db.get_custom_rules()

            def _resolve_current(dom):
                res = preview_rule_match(dom, custom_raw)
                return res.get("policy", "") if res.get("ok") else ""

            overview = db.compute_smart_overview(current_rule_resolver=_resolve_current)
            self._send_json(200, overview)
            return

        if path == "/api/ingress":
            db = get_db()
            env_data = read_env_dict()
            cfg = db.get_ingress_config()
            routes = db.list_ingress_routes()
            vm_ip = (env_data.get("VM_STATIC_IP", "") or "").split("/", 1)[0].strip()
            caddy_status = inspect_container("slipstream-caddy")
            has_token = bool((cfg.get("cf_api_token") or "").strip())
            safe_cfg = dict(cfg)
            safe_cfg["cf_api_token_set"] = has_token
            safe_cfg["cf_api_token"] = ""
            self._send_json(
                200,
                {
                    "config": safe_cfg,
                    "routes": routes,
                    "vm_ip": vm_ip,
                    "effective_ip": (cfg.get("listen_ip") or "").strip() or vm_ip,
                    "admin_port": env_data.get("ADMIN_PORT", "8081"),
                    "webui_port": env_data.get("WEBUI_PORT", "8080"),
                    "mdns_domains": [
                        r["domain"] for r in routes if r.get("enabled") and r.get("domain", "").endswith(".local")
                    ] if cfg.get("enabled") else [],
                    "caddy_status": caddy_status,
                    "root_ca_available": os.path.isfile(CADDY_ROOT_CA_PATH),
                    "caddyfile_preview": render_caddyfile(cfg, routes, redact_token=True),
                },
            )
            return

        if path == "/api/ingress/logs":
            try:
                proc = subprocess.run(
                    ["docker", "logs", "--tail", "80", "slipstream-caddy"],
                    stdout=subprocess.PIPE,
                    stderr=subprocess.STDOUT,
                    universal_newlines=True,
                    timeout=5,
                )
                self._send_json(200, {"ok": proc.returncode == 0, "output": proc.stdout or "暂无 Caddy 日志"})
            except Exception as exc:
                self._send_json(500, {"ok": False, "output": "获取 Caddy 日志失败: {}".format(exc)})
            return

        if path == "/api/ingress/root-ca":
            if not os.path.isfile(CADDY_ROOT_CA_PATH):
                self._send_json(404, {"error": "本地 CA 根证书尚未生成（请先启用本地自签模式并应用配置）"})
                return
            with open(CADDY_ROOT_CA_PATH, "rb") as fh:
                cert_bytes = fh.read()
            self.send_response(200)
            self.send_header("Content-Type", "application/x-x509-ca-cert")
            self.send_header("Content-Disposition", 'attachment; filename="slipstream-local-ca.crt"')
            self.send_header("Content-Length", str(len(cert_bytes)))
            self.end_headers()
            self.wfile.write(cert_bytes)
            return

        if path == "/api/proxy-records":
            poll_mihomo_connections_once()
            qs = urllib.parse.parse_qs(urllib.parse.urlsplit(self.path).query)
            query = (qs.get("q", [""])[0] or "").strip()
            source_ip = (qs.get("source_ip", [""])[0] or "").strip()
            policy = (qs.get("policy", [""])[0] or "").strip()
            active_only = (qs.get("active_only", ["0"])[0] or "0").lower() in ("1", "true", "yes")
            try:
                limit = max(1, min(500, int(qs.get("limit", ["200"])[0])))
            except ValueError:
                limit = 200
            db = get_db()
            payload = db.list_proxy_records(
                query=query,
                source_ip=source_ip,
                policy=policy,
                active_only=active_only,
                limit=limit,
            )
            self._send_json(200, payload)
            return

        if path == "/api/rules/policies":
            db = get_db()
            self._send_json(200, get_available_policies(db))
            return

        if path == "/api/config":
            db = get_db()
            env_data = read_env_dict()
            db_settings = db.get_settings()
            cfg = {k: db_settings.get(k, env_data.get(k, "")) for k in EDITABLE_ENV_KEYS}
            custom_rules = db.get_custom_rules()
            self._send_json(200, {"config": cfg, "custom_rules": custom_rules, "storage": "sqlite"})
            return

        self._send_json(404, {"error": "Unknown API endpoint"})

    def do_PUT(self):
        path = self.path.split("?", 1)[0]
        if not path.startswith("/api/"):
            self._send_json(404, {"error": "Not found"})
            return
        if not self._check_auth():
            return

        m_sub_put = re.match(r"^/api/subscriptions/(\d+)$", path)
        if m_sub_put:
            sub_id = int(m_sub_put.group(1))
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": "无效 JSON: {}".format(exc)})
                return
            db = get_db()
            if not db.get_subscription(sub_id):
                self._send_json(404, {"error": "订阅不存在"})
                return
            errors = validate_subscription_payload(body, partial=True)
            if errors:
                self._send_json(400, {"error": "；".join(errors)})
                return
            fields = {}
            for k in ("name", "url", "fetch_mode", "fetch_proxy"):
                if k in body:
                    fields[k] = str(body[k]).strip()
            if "enabled" in body:
                fields["enabled"] = bool(body["enabled"])
            if "priority" in body:
                fields["priority"] = int(body["priority"])
            updated = db.update_subscription(sub_id, fields)
            sync_subscriptions_export(db, sync_env=True)
            db.record_audit_log("update_subscription", True, 0, "更新机场: {}".format(updated["name"]))
            self._send_json(200, {"ok": True, "subscription": updated})
            return

        m_reg_put = re.match(r"^/api/routing/regions/(\d+)$", path)
        if m_reg_put:
            rid = int(m_reg_put.group(1))
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": "无效 JSON: {}".format(exc)})
                return
            db = get_db()
            if not db.get_region_group(rid):
                self._send_json(404, {"error": "区域组不存在"})
                return
            errors = validate_region_payload(body, partial=True)
            if errors:
                self._send_json(400, {"error": "；".join(errors)})
                return
            fields = {}
            for k in ("name", "strategy", "filter_regex", "ip_type_filter", "line_type_filter", "custom_exclude"):
                if k in body:
                    fields[k] = str(body[k]).strip()
            for k in ("tolerance", "interval_sec", "priority"):
                if k in body:
                    fields[k] = int(body[k])
            if "max_multiplier" in body:
                fields["max_multiplier"] = body["max_multiplier"]
            if "enabled" in body:
                fields["enabled"] = bool(body["enabled"])
            if "providers" in body and isinstance(body["providers"], list):
                fields["providers"] = [str(p).strip() for p in body["providers"] if str(p).strip()]
            try:
                updated = db.update_region_group(rid, fields)
            except Exception as exc:
                self._send_json(400, {"error": "更新失败（可能名称重复）: {}".format(exc)})
                return
            sync_routing_export(db)
            self._send_json(200, {"ok": True, "region": updated})
            return

        m_svc_put = re.match(r"^/api/routing/services/(\d+)$", path)
        if m_svc_put:
            sid = int(m_svc_put.group(1))
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": "无效 JSON: {}".format(exc)})
                return
            db = get_db()
            if not db.get_service_route(sid):
                self._send_json(404, {"error": "服务分流项不存在"})
                return
            fields = {}
            for k in ("name", "description", "target", "ruleset_path", "ruleset_ip_path"):
                if k in body:
                    fields[k] = str(body[k]).strip()
            if "enabled" in body:
                fields["enabled"] = bool(body["enabled"])
            if "priority" in body:
                fields["priority"] = int(body["priority"])
            updated = db.update_service_route(sid, fields)
            sync_routing_export(db)
            self._send_json(200, {"ok": True, "service": updated})
            return

        if path == "/api/dns":
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": "无效 JSON: {}".format(exc)})
                return
            dns_payload = body.get("dns") if isinstance(body.get("dns"), dict) else body
            errors = validate_dns_payload(dns_payload)
            if errors:
                self._send_json(400, {"error": "；".join(errors)})
                return
            cleaned = {
                "adblock_enabled": bool(dns_payload.get("adblock_enabled", True)),
                "adblock_action": str(dns_payload.get("adblock_action", "REJECT")).strip(),
                "adblock_ruleset_url": str(dns_payload.get("adblock_ruleset_url", "")).strip(),
                "cache_algorithm": str(dns_payload.get("cache_algorithm", "arc")).strip(),
                "use_hosts": bool(dns_payload.get("use_hosts", True)),
                "default_nameserver": [str(x).strip() for x in (dns_payload.get("default_nameserver") or []) if str(x).strip()],
                "nameserver": [str(x).strip() for x in (dns_payload.get("nameserver") or []) if str(x).strip()],
                "extra_fake_ip_filter": [str(x).strip() for x in (dns_payload.get("extra_fake_ip_filter") or []) if str(x).strip()],
                "hosts": [
                    {"domain": str(h.get("domain", "")).strip(), "ip": str(h.get("ip", "")).strip()}
                    for h in (dns_payload.get("hosts") or [])
                    if isinstance(h, dict) and str(h.get("domain", "")).strip() and str(h.get("ip", "")).strip()
                ],
            }
            db = get_db()
            saved = db.set_dns_config(cleaned)
            sync_dns_export(db)

            apply_now = bool(body.get("apply", False))
            if not apply_now:
                db.record_audit_log("save_dns", True, 0, "DNS 与去广告配置已保存到 SQLite")
                self._send_json(200, {"ok": True, "saved": True, "dns": saved, "elapsed_ms": 0, "output": "DNS 与去广告配置已保存"})
                return

            cmd = [os.path.join(ROOT_DIR, "scripts", "update.sh")]
            rc, out, elapsed_ms = run_script(cmd)
            db.record_audit_log("apply_dns", rc == 0, elapsed_ms, out)
            self._send_json(
                200 if rc == 0 else 500,
                {"ok": rc == 0, "saved": True, "dns": saved, "returncode": rc, "elapsed_ms": elapsed_ms, "output": out},
            )
            return

        if path == "/api/nodes/profile":
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": "无效 JSON: {}".format(exc)})
                return
            node_key = str(body.get("node_key", "")).strip()
            if not node_key:
                self._send_json(400, {"error": "node_key 不能为空"})
                return
            db = get_db()
            fields = {"manual_override": True}
            for k in ("provider_slug", "node_name", "ip_type", "line_type", "multiplier"):
                if k in body:
                    fields[k] = body[k]
            saved = db.upsert_node_profile(node_key, fields)
            self._send_json(200, {"ok": True, "profile": saved})
            return

        if path == "/api/devices":
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": "无效 JSON: {}".format(exc)})
                return
            ip = str(body.get("ip", "")).strip()
            try:
                ipaddress.ip_address(ip)
            except ValueError:
                self._send_json(400, {"error": "无效的设备 IP 地址"})
                return
            db = get_db()
            saved = db.upsert_device(
                ip=ip,
                alias=str(body.get("alias", "")).strip()[:40],
                category=str(body.get("category", "other")).strip() or "other",
                mac=str(body.get("mac", "")).strip(),
                policy_override=str(body.get("policy_override", "")).strip(),
            )
            sync_devices_export(db)
            self._send_json(200, {"ok": True, "device": saved})
            return

        if path == "/api/ingress/config":
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": "无效 JSON: {}".format(exc)})
                return
            listen_ip = str(body.get("listen_ip", "")).strip()
            if listen_ip:
                try:
                    ipaddress.ip_address(listen_ip)
                except ValueError:
                    self._send_json(400, {"error": "入口监听 IP 格式无效"})
                    return
            update_cfg = {}
            if "enabled" in body:
                update_cfg["enabled"] = bool(body["enabled"])
            if "tls_mode" in body:
                update_cfg["tls_mode"] = str(body["tls_mode"]).strip()
            if "acme_email" in body:
                update_cfg["acme_email"] = str(body["acme_email"]).strip()
            if "listen_ip" in body:
                update_cfg["listen_ip"] = listen_ip
            if body.get("clear_cf_token"):
                update_cfg["cf_api_token"] = ""
            elif "cf_api_token" in body and str(body.get("cf_api_token") or "").strip():
                update_cfg["cf_api_token"] = str(body["cf_api_token"]).strip()
            db = get_db()
            saved = db.set_ingress_config(update_cfg)
            sync_ingress_export(db)
            safe_saved = dict(saved)
            safe_saved["cf_api_token_set"] = bool((saved.get("cf_api_token") or "").strip())
            safe_saved["cf_api_token"] = ""
            self._send_json(200, {"ok": True, "config": safe_saved})
            return

        m_ing_put = re.match(r"^/api/ingress/routes/(\d+)$", path)
        if m_ing_put:
            rid = int(m_ing_put.group(1))
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": "无效 JSON: {}".format(exc)})
                return
            db = get_db()
            if not db.get_ingress_route(rid):
                self._send_json(404, {"error": "内网反代规则不存在"})
                return
            errors = validate_ingress_route_payload(body, partial=True)
            if errors:
                self._send_json(400, {"error": "；".join(errors)})
                return
            fields = {}
            if "domain" in body:
                dom = str(body["domain"]).strip().lower()
                dom = re.sub(r"^https?://", "", dom).split("/", 1)[0].split(":", 1)[0]
                fields["domain"] = dom
            if "upstream" in body:
                fields["upstream"] = normalize_ingress_upstream(body["upstream"])
            for k in ("tls_mode", "note"):
                if k in body:
                    fields[k] = str(body[k]).strip()
            for k in ("enabled", "insecure_skip_verify", "websocket"):
                if k in body:
                    fields[k] = bool(body[k])
            try:
                updated = db.update_ingress_route(rid, fields)
            except Exception as exc:
                self._send_json(400, {"error": "更新失败（可能域名重复）: {}".format(exc)})
                return
            sync_ingress_export(db)
            self._send_json(200, {"ok": True, "route": updated})
            return

        if path == "/api/sentinel/config":
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": "无效 JSON: {}".format(exc)})
                return
            db = get_db()
            saved = db.set_sentinel_config(
                {
                    "enabled": bool(body.get("enabled", True)),
                    "notify_new_device": bool(body.get("notify_new_device", True)),
                    "traffic_spike_mb": max(10, int(body.get("traffic_spike_mb", 500) or 500)),
                    "adblock_burst_threshold": max(5, int(body.get("adblock_burst_threshold", 50) or 50)),
                }
            )
            self._send_json(200, {"ok": True, "config": saved})
            return

        if path == "/api/config":
            try:
                body = self._read_json_body()
            except Exception as exc:
                self._send_json(400, {"error": "无效 JSON: {}".format(exc)})
                return

            db = get_db()
            cfg = body.get("config")
            if isinstance(cfg, dict):
                merged = read_env_dict()
                merged.update(db.get_settings())
                for k in EDITABLE_ENV_KEYS:
                    if k in cfg:
                        merged[k] = str(cfg[k]).strip()
                errors = validate_config_payload(merged)
                if errors:
                    self._send_json(400, {"error": "；".join(errors)})
                    return
                updates = {k: merged[k] for k in EDITABLE_ENV_KEYS if k in cfg}
                if updates:
                    db.set_settings(updates)
                    write_env_updates(updates)

            saved_rules = None
            if "custom_rules" in body and isinstance(body["custom_rules"], str):
                db.set_custom_rules(body["custom_rules"])
                os.makedirs(os.path.dirname(CUSTOM_RULES_FILE), exist_ok=True)
                tmp_rules = "{}.tmp.{}".format(CUSTOM_RULES_FILE, os.getpid())
                with open(tmp_rules, "w", encoding="utf-8") as fh:
                    fh.write(body["custom_rules"])
                os.replace(tmp_rules, CUSTOM_RULES_FILE)
                saved_rules = body["custom_rules"]

            apply_now = bool(body.get("apply", True))
            skip_fetch = bool(body.get("skip_fetch", False))
            if not apply_now:
                db.record_audit_log("save_config", True, 0, "配置已写入 SQLite 并同步至磁盘")
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "saved": True,
                        "storage": "sqlite",
                        "custom_rules": saved_rules,
                        "elapsed_ms": 0,
                        "output": "配置已写入 SQLite 并同步至磁盘（未触发重载）",
                    },
                )
                return

            cmd = [os.path.join(ROOT_DIR, "scripts", "update.sh")]
            if skip_fetch:
                cmd.append("--skip-fetch")
            rc, out, elapsed_ms = run_script(cmd)
            db.record_audit_log("save_and_apply", rc == 0, elapsed_ms, out)
            self._send_json(
                200 if rc == 0 else 500,
                {
                    "ok": rc == 0,
                    "saved": True,
                    "storage": "sqlite",
                    "custom_rules": saved_rules,
                    "returncode": rc,
                    "elapsed_ms": elapsed_ms,
                    "output": out,
                },
            )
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

        if path == "/api/subscriptions":
            errors = validate_subscription_payload(body, partial=False)
            if errors:
                self._send_json(400, {"error": "；".join(errors)})
                return
            db = get_db()
            created = db.create_subscription(
                name=str(body.get("name", "")).strip(),
                url=str(body.get("url", "")).strip(),
                enabled=bool(body.get("enabled", True)),
                priority=int(body.get("priority", 100)),
                fetch_mode=str(body.get("fetch_mode", "auto")).strip() or "auto",
                fetch_proxy=str(body.get("fetch_proxy", "")).strip(),
            )
            sync_subscriptions_export(db, sync_env=True)
            db.record_audit_log("create_subscription", True, 0, "新增机场: {}".format(created["name"]))
            self._send_json(201, {"ok": True, "subscription": created})
            return

        if path == "/api/routing/regions":
            errors = validate_region_payload(body, partial=False)
            if errors:
                self._send_json(400, {"error": "；".join(errors)})
                return
            db = get_db()
            try:
                created = db.create_region_group(
                    name=str(body.get("name", "")).strip(),
                    strategy=str(body.get("strategy", "url-test")).strip() or "url-test",
                    filter_regex=str(body.get("filter_regex", "")).strip(),
                    providers=body.get("providers") if isinstance(body.get("providers"), list) else [],
                    tolerance=int(body.get("tolerance", 50)),
                    interval_sec=int(body.get("interval_sec", 300)),
                    enabled=bool(body.get("enabled", True)),
                    priority=int(body.get("priority", 100)),
                    ip_type_filter=str(body.get("ip_type_filter", "any")).strip() or "any",
                    line_type_filter=str(body.get("line_type_filter", "any")).strip() or "any",
                    max_multiplier=body.get("max_multiplier"),
                    custom_exclude=str(body.get("custom_exclude", "")).strip(),
                )
            except Exception as exc:
                self._send_json(400, {"error": "创建失败（可能名称已存在）: {}".format(exc)})
                return
            sync_routing_export(db)
            self._send_json(201, {"ok": True, "region": created})
            return

        if path == "/api/routing/reset-defaults":
            db = get_db()
            db.seed_default_routing_if_empty(force=True)
            payload = sync_routing_export(db)
            db.record_audit_log("reset_routing", True, 0, "已重置为业内推荐默认区域与服务分流配置")
            self._send_json(200, {"ok": True, "regions": payload["regions"], "services": payload["services"]})
            return

        m_sub_test = re.match(r"^/api/subscriptions/(\d+)/test$", path)
        if m_sub_test:
            sub_id = int(m_sub_test.group(1))
            db = get_db()
            sub = db.get_subscription(sub_id)
            if not sub:
                self._send_json(404, {"error": "订阅不存在"})
                return
            env_data = read_env_dict()
            db_settings = db.get_settings()
            fetch_mode = sub.get("fetch_mode") or db_settings.get("SUB_FETCH_MODE", "auto")
            fetch_proxy = sub.get("fetch_proxy") or db_settings.get("SUB_FETCH_PROXY", "")
            mixed_port = env_data.get("MIXED_PORT", "7890")
            result = test_subscription_url(sub["url"], fetch_mode=fetch_mode, fetch_proxy=fetch_proxy, mixed_port=mixed_port)
            db.record_subscription_test(sub["url"], result)
            updated_sub = db.update_subscription_test_result(sub_id, result)
            result["subscription"] = updated_sub
            self._send_json(200 if result.get("ok") else 422, result)
            return

        if path == "/api/dns/test":
            domain = str(body.get("domain", "")).strip()
            result = test_local_dns_query(domain)
            self._send_json(200 if result.get("ok") else 422, result)
            return

        if path == "/api/nodes/healthcheck":
            env_data = read_env_dict()
            api_port = env_data.get("API_PORT", "9090")
            api_secret = env_data.get("API_SECRET", "")
            resp = fetch_clash_json(api_port, api_secret, "/providers/proxies") or {}
            providers_map = resp.get("providers") or {}
            checked = []
            for slug, info in providers_map.items():
                if isinstance(info, dict) and info.get("vehicleType") != "Compatible":
                    fetch_clash_json(api_port, api_secret, "/providers/proxies/{}/healthcheck".format(urllib.parse.quote(slug, safe="")), timeout=12)
                    checked.append(slug)
            db = get_db()
            self._send_json(200, {"ok": True, "checked": checked, "nodes": get_enriched_nodes(db)})
            return

        if path == "/api/nodes/probe-ip":
            provider_slug = str(body.get("provider_slug", "")).strip()
            node_name = str(body.get("node_name", "")).strip()
            if not provider_slug or not node_name:
                self._send_json(400, {"error": "provider_slug 与 node_name 不能为空"})
                return
            db = get_db()
            result = probe_node_ip_quality(db, provider_slug, node_name)
            self._send_json(200 if result.get("ok") else 422, result)
            return

        if path == "/api/nodes/check-unlock":
            provider_slug = str(body.get("provider_slug", "")).strip()
            node_name = str(body.get("node_name", "")).strip()
            if not provider_slug or not node_name:
                self._send_json(400, {"error": "provider_slug 与 node_name 不能为空"})
                return
            db = get_db()
            result = check_node_unlock_matrix(db, provider_slug, node_name)
            self._send_json(200 if result.get("ok") else 422, result)
            return

        if path == "/api/sentinel/scan":
            db = get_db()
            res = run_sentinel_scan(db)
            self._send_json(200, {"ok": True, **res, "events": db.list_sentinel_events(50)})
            return

        if path == "/api/sentinel/ack":
            db = get_db()
            db.ack_all_sentinel_events()
            self._send_json(200, {"ok": True})
            return

        if path == "/api/tailscale/action":
            action = str(body.get("action", "")).strip()
            if action not in ("install", "up", "down"):
                self._send_json(400, {"error": "不支持的 Tailscale 操作"})
                return
            cmd = [os.path.join(ROOT_DIR, "scripts", "tailscale-setup.sh"), action]
            if action == "up":
                lan_cidr = str(body.get("lan_cidr", "")).strip()
                auth_key = str(body.get("auth_key", "")).strip()
                if lan_cidr:
                    cmd.extend(["--lan-cidr", lan_cidr])
                if auth_key:
                    cmd.extend(["--auth-key", auth_key])
                if body.get("exit_node") is False:
                    cmd.append("--no-exit-node")
            rc, out, elapsed_ms = run_script(cmd, timeout=180)
            db = get_db()
            db.record_audit_log("tailscale_" + action, rc == 0, elapsed_ms, out)
            self._send_json(200 if rc == 0 else 500, {"ok": rc == 0, "returncode": rc, "elapsed_ms": elapsed_ms, "output": out})
            return

        if path == "/api/smart/domains":
            dom = str(body.get("domain", "")).strip().lower()
            dom = re.sub(r"^https?://", "", dom).split("/", 1)[0].split(":", 1)[0]
            if not dom or not re.match(r"^[a-z0-9.-]+\.[a-z]{2,}$", dom):
                self._send_json(400, {"error": "请输入有效的域名（如 github.com）"})
                return
            db = get_db()
            db.add_smart_domain(dom, str(body.get("note", "")).strip()[:60])
            self._send_json(201, {"ok": True, "domain": dom})
            return

        if path == "/api/smart/race":
            db = get_db()
            dom = str(body.get("domain", "")).strip()
            target_domains = [dom] if dom else None
            t0 = time.monotonic()
            res = race_domains_across_paths(db, target_domains=target_domains)
            res["elapsed_ms"] = int((time.monotonic() - t0) * 1000)
            db.record_audit_log("smart_race", True, res["elapsed_ms"], "竞速完成：{} 次探测，路径 {}".format(res["probed"], ", ".join(res["paths"])))
            self._send_json(200, res)
            return

        if path == "/api/smart/apply":
            items = body.get("items")
            if not isinstance(items, list) or len(items) == 0:
                self._send_json(400, {"error": "请提供要采纳的优化项列表"})
                return
            db = get_db()
            apply_smart_rules_to_custom(db, items)
            cmd = [os.path.join(ROOT_DIR, "scripts", "update.sh"), "--skip-fetch"]
            rc, out, elapsed_ms = run_script(cmd)
            db.record_audit_log("smart_apply", rc == 0, elapsed_ms, out)
            self._send_json(
                200 if rc == 0 else 500,
                {"ok": rc == 0, "saved": True, "returncode": rc, "elapsed_ms": elapsed_ms, "output": out},
            )
            return

        if path == "/api/ingress/routes":
            errors = validate_ingress_route_payload(body, partial=False)
            if errors:
                self._send_json(400, {"error": "；".join(errors)})
                return
            dom = str(body.get("domain", "")).strip().lower()
            dom = re.sub(r"^https?://", "", dom).split("/", 1)[0].split(":", 1)[0]
            upstream = normalize_ingress_upstream(body.get("upstream", ""))
            db = get_db()
            try:
                created = db.create_ingress_route(
                    domain=dom,
                    upstream=upstream,
                    tls_mode=str(body.get("tls_mode", "inherit")).strip() or "inherit",
                    insecure_skip_verify=bool(body.get("insecure_skip_verify", False)),
                    websocket=bool(body.get("websocket", True)),
                    enabled=bool(body.get("enabled", True)),
                    note=str(body.get("note", "")).strip()[:80],
                )
            except Exception as exc:
                self._send_json(400, {"error": "添加失败（可能域名已存在）: {}".format(exc)})
                return
            sync_ingress_export(db)
            db.record_audit_log("create_ingress_route", True, 0, "新增内网反代: {} -> {}".format(dom, upstream))
            self._send_json(201, {"ok": True, "route": created})
            return

        if path == "/api/ingress/test-upstream":
            upstream = str(body.get("upstream", "")).strip()
            result = test_ingress_upstream(upstream)
            self._send_json(200 if result.get("ok") else 422, result)
            return

        if path == "/api/ingress/apply":
            db = get_db()
            sync_ingress_export(db)
            rc1, out1, ms1 = run_script([os.path.join(ROOT_DIR, "scripts", "ingress-apply.sh")], timeout=180)
            if rc1 != 0:
                combined = "=== [1/2] 应用 Caddy 反代服务失败（已跳过 DNS 劫持以免影响原访问）===\n{}".format((out1 or "").strip())
                db.record_audit_log("ingress_apply", False, ms1, combined)
                self._send_json(500, {"ok": False, "caddy_ok": False, "dns_ok": False, "elapsed_ms": ms1, "output": combined})
                return
            rc2, out2, ms2 = run_script([os.path.join(ROOT_DIR, "scripts", "update.sh"), "--skip-fetch"], timeout=120)
            ok = rc1 == 0 and rc2 == 0
            combined = "=== [1/2] 应用 Caddy 反代服务 ===\n{}\n=== [2/2] 同步 mihomo DNS 分流与直连规则 ===\n{}".format(
                (out1 or "").strip(), (out2 or "").strip()
            )
            db.record_audit_log("ingress_apply", ok, ms1 + ms2, combined)
            self._send_json(
                200 if ok else 500,
                {
                    "ok": ok,
                    "caddy_ok": rc1 == 0,
                    "dns_ok": rc2 == 0,
                    "elapsed_ms": ms1 + ms2,
                    "output": combined,
                },
            )
            return

        if path == "/api/actions/probe":
            env_data = read_env_dict()
            res = run_connectivity_probe(env_data.get("MIXED_PORT", "7890"))
            self._send_json(200, res)
            return

        if path == "/api/clash/select":
            group = str(body.get("group", "")).strip()
            name = str(body.get("name", "")).strip()
            if not group or not name:
                self._send_json(400, {"error": "group 与 name 不能为空"})
                return
            env_data = read_env_dict()
            quoted_grp = urllib.parse.quote(group, safe="")
            res = fetch_clash_json(
                env_data.get("API_PORT", "9090"),
                env_data.get("API_SECRET", ""),
                "/proxies/{}".format(quoted_grp),
                method="PUT",
                body_obj={"name": name},
            )
            ok = res is not None
            self._send_json(200 if ok else 500, {"ok": ok, "group": group, "now": name})
            return

        if path == "/api/actions/test-subscription":
            db = get_db()
            env_data = read_env_dict()
            db_settings = db.get_settings()
            url = str(body.get("url", "")).strip()
            fetch_mode = str(body.get("fetch_mode", db_settings.get("SUB_FETCH_MODE", env_data.get("SUB_FETCH_MODE", "auto")))).strip()
            fetch_proxy = str(body.get("fetch_proxy", db_settings.get("SUB_FETCH_PROXY", env_data.get("SUB_FETCH_PROXY", "")))).strip()
            mixed_port = env_data.get("MIXED_PORT", "7890")
            result = test_subscription_url(url, fetch_mode=fetch_mode, fetch_proxy=fetch_proxy, mixed_port=mixed_port)
            db.record_subscription_test(url, result)
            self._send_json(200 if result.get("ok") else 422, result)
            return

        if path == "/api/rules/validate":
            db = get_db()
            raw = str(body.get("raw", ""))
            valid_names = get_available_policies(db)["valid_names"]
            result = validate_and_fix_rules(raw, extra_valid_policies=valid_names)
            self._send_json(200, result)
            return

        if path == "/api/rules/preview":
            target = str(body.get("target", ""))
            raw = str(body.get("raw", ""))
            result = preview_rule_match(target, raw)
            self._send_json(200 if result.get("ok") else 400, result)
            return

        if path == "/api/actions/update":
            cmd = [os.path.join(ROOT_DIR, "scripts", "update.sh")]
            if body.get("force"):
                cmd.append("--force")
            if body.get("skip_fetch"):
                cmd.append("--skip-fetch")
            rc, out, elapsed_ms = run_script(cmd)
            self._send_json(
                200 if rc == 0 else 500,
                {"ok": rc == 0, "returncode": rc, "elapsed_ms": elapsed_ms, "output": out},
            )
            return

        if path == "/api/actions/rollback":
            target = str(body.get("target", "1")).strip()
            if not (target.isdigit() or re.match(r"^config\.[A-Za-z0-9._-]+\.yaml$", target)):
                self._send_json(400, {"error": "无效的备份目标参数"})
                return
            cmd = [os.path.join(ROOT_DIR, "scripts", "rollback.sh"), target]
            rc, out, elapsed_ms = run_script(cmd)
            self._send_json(
                200 if rc == 0 else 500,
                {"ok": rc == 0, "returncode": rc, "elapsed_ms": elapsed_ms, "output": out},
            )
            return

        if path == "/api/actions/check-update":
            cmd = [os.path.join(ROOT_DIR, "scripts", "check-update.sh")]
            rc, out, elapsed_ms = run_script(cmd, timeout=60)
            self._send_json(
                200 if rc == 0 else 500,
                {
                    "ok": rc == 0,
                    "returncode": rc,
                    "elapsed_ms": elapsed_ms,
                    "output": out,
                    "update_status": read_update_status(),
                },
            )
            return

        if path == "/api/actions/self-update":
            db = get_db()
            cmd = [os.path.join(ROOT_DIR, "scripts", "self-update.sh"), "--from-webui"]
            tag = str(body.get("tag", "")).strip()
            if tag:
                if not re.match(r"^v?[0-9A-Za-z._-]+$", tag):
                    self._send_json(400, {"error": "无效的版本标签格式"})
                    return
                cmd.extend(["--tag", tag])
            rc, out, elapsed_ms = run_script(cmd, timeout=240)
            db.record_audit_log("self_update", rc == 0, elapsed_ms, out)
            self._send_json(
                200 if rc == 0 else 500,
                {"ok": rc == 0, "returncode": rc, "elapsed_ms": elapsed_ms, "output": out},
            )
            return

        if path == "/api/actions/test-notify":
            cmd = [
                os.path.join(ROOT_DIR, "scripts", "lib", "notify.sh"),
                "info",
                "Slipstream 测试通知",
                "来自 Web 管理控制台的告警通道连通性测试。",
            ]
            rc, out, elapsed_ms = run_script(cmd, timeout=20)
            self._send_json(
                200 if rc == 0 else 500,
                {"ok": rc == 0, "returncode": rc, "elapsed_ms": elapsed_ms, "output": out},
            )
            return

        self._send_json(404, {"error": "Unknown API endpoint"})

    def do_DELETE(self):
        path = self.path.split("?", 1)[0]
        if not path.startswith("/api/"):
            self._send_json(404, {"error": "Not found"})
            return
        if not self._check_auth():
            return

        m_sub_del = re.match(r"^/api/subscriptions/(\d+)$", path)
        if m_sub_del:
            sub_id = int(m_sub_del.group(1))
            db = get_db()
            existing = db.get_subscription(sub_id)
            if not existing:
                self._send_json(404, {"error": "订阅不存在"})
                return
            db.delete_subscription(sub_id)
            sync_subscriptions_export(db, sync_env=True)
            db.record_audit_log("delete_subscription", True, 0, "删除机场: {}".format(existing["name"]))
            self._send_json(200, {"ok": True})
            return

        m_reg_del = re.match(r"^/api/routing/regions/(\d+)$", path)
        if m_reg_del:
            rid = int(m_reg_del.group(1))
            db = get_db()
            if not db.get_region_group(rid):
                self._send_json(404, {"error": "区域组不存在"})
                return
            db.delete_region_group(rid)
            sync_routing_export(db)
            self._send_json(200, {"ok": True})
            return

        if path == "/api/proxy-records":
            db = get_db()
            db.clear_proxy_records()
            self._send_json(200, {"ok": True})
            return

        m_dev_del = re.match(r"^/api/devices/([0-9a-fA-F.:]+)$", path)
        if m_dev_del:
            ip = m_dev_del.group(1)
            db = get_db()
            db.delete_device(ip)
            sync_devices_export(db)
            self._send_json(200, {"ok": True})
            return

        m_smart_del = re.match(r"^/api/smart/domains/([A-Za-z0-9._-]+)$", path)
        if m_smart_del:
            dom = m_smart_del.group(1)
            db = get_db()
            db.delete_smart_domain(dom)
            self._send_json(200, {"ok": True})
            return

        m_ing_del = re.match(r"^/api/ingress/routes/(\d+)$", path)
        if m_ing_del:
            rid = int(m_ing_del.group(1))
            db = get_db()
            existing = db.get_ingress_route(rid)
            if not existing:
                self._send_json(404, {"error": "内网反代规则不存在"})
                return
            db.delete_ingress_route(rid)
            sync_ingress_export(db)
            db.record_audit_log("delete_ingress_route", True, 0, "删除内网反代: {}".format(existing["domain"]))
            self._send_json(200, {"ok": True})
            return

        m_conn_del = re.match(r"^/api/connections/([A-Za-z0-9._-]+)$", path)
        if m_conn_del:
            conn_id = m_conn_del.group(1)
            env_data = read_env_dict()
            ok = delete_clash_connection(env_data.get("API_PORT", "9090"), env_data.get("API_SECRET", ""), conn_id)
            self._send_json(200 if ok else 500, {"ok": ok})
            return

        self._send_json(404, {"error": "Unknown API endpoint"})


def _parse_mdns_query_names(packet):
    """解析 mDNS (RFC 6762) 查询报文中的所有 A/ANY 域名。"""
    if not packet or len(packet) < 12:
        return []
    flags, qdcount = struct.unpack("!HH", packet[2:6])
    if flags & 0x8000:
        return []
    offset = 12
    names = []
    for _ in range(qdcount):
        labels = []
        jumped = False
        orig_offset = offset
        hops = 0
        while offset < len(packet) and hops < 16:
            length = packet[offset]
            if length == 0:
                offset += 1
                break
            if (length & 0xC0) == 0xC0:
                if offset + 1 >= len(packet):
                    return names
                ptr = ((length & 0x3F) << 8) | packet[offset + 1]
                if not jumped:
                    orig_offset = offset + 2
                    jumped = True
                offset = ptr
                hops += 1
                continue
            offset += 1
            if offset + length > len(packet):
                return names
            labels.append(packet[offset : offset + length].decode("utf-8", errors="ignore"))
            offset += length
        if jumped:
            offset = orig_offset
        if offset + 4 > len(packet):
            break
        qtype, _qclass = struct.unpack("!HH", packet[offset : offset + 4])
        offset += 4
        if qtype in (1, 255) and labels:
            names.append(".".join(labels).lower())
    return names


def _build_mdns_response(domain, ipv4, ttl=120):
    """构造标准 mDNS A 记录应答报文，使 macOS / iOS / Linux 局域网直接解析 *.local 域名。"""
    qname = b"".join(
        bytes([len(p)]) + p.encode("ascii", errors="ignore")
        for p in domain.strip(".").lower().split(".")
        if p
    ) + b"\x00"
    header = struct.pack("!HHHHHH", 0, 0x8400, 0, 1, 0, 0)
    rdata = socket.inet_aton(ipv4)
    answer = qname + struct.pack("!HHIH", 1, 0x8001, int(ttl), 4) + rdata
    return header + answer


def _start_mdns_responder():
    """后台监听 224.0.0.251:5353，自动响应已启用的 *.local 内网反代域名。"""
    def _loop():
        mcast_grp = "224.0.0.251"
        mcast_port = 5353
        try:
            sock = socket.socket(socket.AF_INET, socket.SOCK_DGRAM, socket.IPPROTO_UDP)
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            if hasattr(socket, "SO_REUSEPORT"):
                try:
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEPORT, 1)
                except OSError:
                    pass
            sock.bind(("", mcast_port))
            mreq = struct.pack("4s4s", socket.inet_aton(mcast_grp), socket.inet_aton("0.0.0.0"))
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, mreq)
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 255)
        except Exception as exc:
            sys.stderr.write("[slipstream-mdns] 监听 5353 跳过: {}\n".format(exc))
            return

        cache_ts = 0.0
        local_domains = set()
        target_ip = ""

        while True:
            try:
                data, _addr = sock.recvfrom(2048)
            except Exception:
                time.sleep(0.5)
                continue
            now = time.monotonic()
            if now - cache_ts > 5.0:
                cache_ts = now
                try:
                    db = get_db()
                    cfg = db.get_ingress_config()
                    if cfg.get("enabled"):
                        env_data = read_env_dict()
                        vm_ip = (env_data.get("VM_STATIC_IP", "") or "").split("/", 1)[0].strip()
                        target_ip = (cfg.get("listen_ip") or "").strip() or vm_ip
                        local_domains = {
                            r["domain"].lower()
                            for r in db.list_ingress_routes()
                            if r.get("enabled") and r.get("domain", "").lower().endswith(".local")
                        }
                    else:
                        local_domains = set()
                except Exception:
                    pass
            if not local_domains or not target_ip:
                continue
            for qname in _parse_mdns_query_names(data):
                if qname in local_domains:
                    try:
                        resp = _build_mdns_response(qname, target_ip)
                        sock.sendto(resp, (mcast_grp, mcast_port))
                    except Exception:
                        pass

    t = threading.Thread(target=_loop, name="slipstream-mdns", daemon=True)
    t.start()
    return t


def main():
    env_data = read_env_dict()
    bind_host = os.environ.get("SLIPSTREAM_ADMIN_HOST", "0.0.0.0")
    port = int(os.environ.get("SLIPSTREAM_ADMIN_PORT", env_data.get("ADMIN_PORT", "8081")))
    _start_connection_collector(interval=3)
    _start_mdns_responder()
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
