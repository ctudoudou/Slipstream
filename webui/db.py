#!/usr/bin/env python3
"""Slipstream 轻量级 SQLite 存储模块（Python 3 标准库 sqlite3，零外部依赖）。

职责：
- 持久化保存 Web 管理控制台的配置项、自定义规则、订阅测试记录与操作日志；
- 首次启动自动从现有 .env 与 config/custom-rules.yaml 导入初始数据；
- 写入配置时保证事务原子性，由上层同步投影到 .env 与 config/custom-rules.yaml 供 bash 脚本使用。
"""

import json
import os
import sqlite3
import time


class SlipstreamDB:
    def __init__(self, db_path):
        self.db_path = db_path
        parent = os.path.dirname(os.path.abspath(db_path))
        os.makedirs(parent, exist_ok=True)
        self._init_schema()

    def _connect(self):
        conn = sqlite3.connect(self.db_path, timeout=10)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("PRAGMA temp_store=MEMORY;")
        conn.execute("PRAGMA cache_size=-4000;")
        return conn

    def _init_schema(self):
        with self._connect() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS custom_rules (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    content TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS subscriptions (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    slug TEXT UNIQUE NOT NULL,
                    name TEXT NOT NULL,
                    url TEXT NOT NULL,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    priority INTEGER NOT NULL DEFAULT 100,
                    fetch_mode TEXT NOT NULL DEFAULT 'auto',
                    fetch_proxy TEXT NOT NULL DEFAULT '',
                    last_test_ok INTEGER,
                    last_test_ms INTEGER,
                    last_node_count INTEGER,
                    last_tested_at TEXT DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS subscription_tests (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    url TEXT NOT NULL,
                    ok INTEGER NOT NULL,
                    via TEXT DEFAULT '',
                    http_code TEXT DEFAULT '',
                    elapsed_ms INTEGER DEFAULT 0,
                    size_bytes INTEGER DEFAULT 0,
                    node_count INTEGER DEFAULT 0,
                    node_types_json TEXT DEFAULT '{}',
                    error TEXT DEFAULT '',
                    tested_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS audit_logs (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    action TEXT NOT NULL,
                    ok INTEGER NOT NULL,
                    elapsed_ms INTEGER DEFAULT 0,
                    output TEXT DEFAULT '',
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS proxy_records (
                    conn_id TEXT PRIMARY KEY,
                    source_ip TEXT NOT NULL DEFAULT '',
                    source_port TEXT NOT NULL DEFAULT '',
                    host TEXT NOT NULL DEFAULT '',
                    destination_ip TEXT NOT NULL DEFAULT '',
                    destination_port TEXT NOT NULL DEFAULT '',
                    network TEXT NOT NULL DEFAULT '',
                    inbound_type TEXT NOT NULL DEFAULT '',
                    rule TEXT NOT NULL DEFAULT '',
                    rule_payload TEXT NOT NULL DEFAULT '',
                    chains_json TEXT NOT NULL DEFAULT '[]',
                    policy TEXT NOT NULL DEFAULT '',
                    upload INTEGER NOT NULL DEFAULT 0,
                    download INTEGER NOT NULL DEFAULT 0,
                    active INTEGER NOT NULL DEFAULT 1,
                    started_at TEXT NOT NULL DEFAULT '',
                    last_seen_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_proxy_records_last_seen ON proxy_records(last_seen_at DESC);
                CREATE INDEX IF NOT EXISTS idx_proxy_records_source_ip ON proxy_records(source_ip);

                CREATE TABLE IF NOT EXISTS region_groups (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    name TEXT UNIQUE NOT NULL,
                    strategy TEXT NOT NULL DEFAULT 'url-test',
                    filter_regex TEXT NOT NULL DEFAULT '',
                    providers_json TEXT NOT NULL DEFAULT '[]',
                    tolerance INTEGER NOT NULL DEFAULT 50,
                    interval_sec INTEGER NOT NULL DEFAULT 300,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    priority INTEGER NOT NULL DEFAULT 100,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS service_routes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    slug TEXT UNIQUE NOT NULL,
                    name TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    ruleset_path TEXT NOT NULL DEFAULT '',
                    ruleset_ip_path TEXT NOT NULL DEFAULT '',
                    target TEXT NOT NULL DEFAULT 'Proxy',
                    enabled INTEGER NOT NULL DEFAULT 1,
                    priority INTEGER NOT NULL DEFAULT 100,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS dns_config (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    config_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS node_profiles (
                    node_key TEXT PRIMARY KEY,
                    provider_slug TEXT NOT NULL DEFAULT '',
                    node_name TEXT NOT NULL DEFAULT '',
                    ip_type TEXT NOT NULL DEFAULT '',
                    line_type TEXT NOT NULL DEFAULT '',
                    multiplier REAL,
                    exit_ip TEXT NOT NULL DEFAULT '',
                    isp TEXT NOT NULL DEFAULT '',
                    asn TEXT NOT NULL DEFAULT '',
                    is_hosting INTEGER,
                    country TEXT NOT NULL DEFAULT '',
                    manual_override INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS devices (
                    ip TEXT PRIMARY KEY,
                    alias TEXT NOT NULL DEFAULT '',
                    category TEXT NOT NULL DEFAULT 'other',
                    mac TEXT NOT NULL DEFAULT '',
                    policy_override TEXT NOT NULL DEFAULT '',
                    first_seen_at TEXT NOT NULL,
                    last_seen_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS sentinel_config (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    config_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS sentinel_events (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    event_type TEXT NOT NULL,
                    severity TEXT NOT NULL DEFAULT 'warning',
                    source_ip TEXT NOT NULL DEFAULT '',
                    title TEXT NOT NULL,
                    detail TEXT NOT NULL DEFAULT '',
                    acknowledged INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS smart_watch_domains (
                    domain TEXT PRIMARY KEY,
                    note TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS path_probes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    domain TEXT NOT NULL,
                    path_name TEXT NOT NULL,
                    ok INTEGER NOT NULL,
                    http_code TEXT NOT NULL DEFAULT '',
                    ttfb_ms INTEGER NOT NULL DEFAULT 0,
                    is_peak INTEGER NOT NULL DEFAULT 0,
                    probed_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_path_probes_domain ON path_probes(domain, probed_at DESC);

                CREATE TABLE IF NOT EXISTS ingress_config (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    enabled INTEGER NOT NULL DEFAULT 0,
                    tls_mode TEXT NOT NULL DEFAULT 'cloudflare',
                    cf_api_token TEXT NOT NULL DEFAULT '',
                    acme_email TEXT NOT NULL DEFAULT '',
                    listen_ip TEXT NOT NULL DEFAULT '',
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS ingress_routes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    domain TEXT NOT NULL UNIQUE,
                    upstream TEXT NOT NULL,
                    tls_mode TEXT NOT NULL DEFAULT 'inherit',
                    insecure_skip_verify INTEGER NOT NULL DEFAULT 0,
                    websocket INTEGER NOT NULL DEFAULT 1,
                    enabled INTEGER NOT NULL DEFAULT 1,
                    note TEXT NOT NULL DEFAULT '',
                    updated_at TEXT NOT NULL
                );
                """
            )
            # 向后兼容老数据库：为 node_profiles 补充解锁检测列
            np_cols = {
                row["name"] for row in conn.execute("PRAGMA table_info(node_profiles)").fetchall()
            }
            for col_name, col_def in (
                ("unlock_json", "TEXT NOT NULL DEFAULT '{}'"),
                ("unlock_checked_at", "TEXT NOT NULL DEFAULT ''"),
            ):
                if col_name not in np_cols:
                    conn.execute("ALTER TABLE node_profiles ADD COLUMN {} {}".format(col_name, col_def))
            # 向后兼容老数据库：为 region_groups 补充多维筛选列
            existing_cols = {
                row["name"] for row in conn.execute("PRAGMA table_info(region_groups)").fetchall()
            }
            for col_name, col_def in (
                ("ip_type_filter", "TEXT NOT NULL DEFAULT 'any'"),
                ("line_type_filter", "TEXT NOT NULL DEFAULT 'any'"),
                ("max_multiplier", "REAL DEFAULT NULL"),
                ("custom_exclude", "TEXT NOT NULL DEFAULT ''"),
            ):
                if col_name not in existing_cols:
                    conn.execute("ALTER TABLE region_groups ADD COLUMN {} {}".format(col_name, col_def))
        try:
            os.chmod(self.db_path, 0o600)
        except OSError:
            pass

    @staticmethod
    def _now():
        return time.strftime("%Y-%m-%d %H:%M:%S")

    def bootstrap_if_empty(self, env_defaults, custom_rules_text):
        """若数据库尚未初始化数据，则从 .env 与 custom-rules.yaml 导入基线。"""
        now = self._now()
        with self._connect() as conn:
            cur = conn.execute("SELECT COUNT(*) AS cnt FROM settings")
            if cur.fetchone()["cnt"] == 0 and env_defaults:
                conn.executemany(
                    "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
                    [(k, str(v), now) for k, v in env_defaults.items()],
                )

            cur_r = conn.execute("SELECT COUNT(*) AS cnt FROM custom_rules WHERE id = 1")
            if cur_r.fetchone()["cnt"] == 0:
                conn.execute(
                    "INSERT INTO custom_rules (id, content, updated_at) VALUES (1, ?, ?)",
                    (custom_rules_text or "", now),
                )

            cur_s = conn.execute("SELECT COUNT(*) AS cnt FROM subscriptions")
            if cur_s.fetchone()["cnt"] == 0 and env_defaults:
                primary_url = (env_defaults.get("SUB_URL_PRIMARY") or "").strip()
                backup_url = (env_defaults.get("SUB_URL_BACKUP") or "").strip()
                f_mode = (env_defaults.get("SUB_FETCH_MODE") or "auto").strip() or "auto"
                f_proxy = (env_defaults.get("SUB_FETCH_PROXY") or "").strip()
                if primary_url:
                    conn.execute(
                        """
                        INSERT INTO subscriptions (slug, name, url, enabled, priority, fetch_mode, fetch_proxy, created_at, updated_at)
                        VALUES (?, ?, ?, 1, 10, ?, ?, ?, ?)
                        """,
                        ("sub_1", "主订阅", primary_url, f_mode, f_proxy, now, now),
                    )
                if backup_url:
                    conn.execute(
                        """
                        INSERT INTO subscriptions (slug, name, url, enabled, priority, fetch_mode, fetch_proxy, created_at, updated_at)
                        VALUES (?, ?, ?, 1, 20, ?, ?, ?, ?)
                        """,
                        ("sub_2", "备用订阅", backup_url, f_mode, f_proxy, now, now),
                    )

        self.seed_default_routing_if_empty()
        self.seed_default_dns_if_empty()
        self.seed_default_sentinel_if_empty()
        self.seed_default_smart_domains_if_empty()

    @staticmethod
    def default_dns_config():
        return {
            "adblock_enabled": True,
            "adblock_action": "REJECT",
            "adblock_ruleset_url": "",
            "cache_algorithm": "arc",
            "use_hosts": True,
            "default_nameserver": ["223.5.5.5", "119.29.29.29"],
            "nameserver": [
                "https://dns.alidns.com/dns-query",
                "https://doh.pub/dns-query",
            ],
            "extra_fake_ip_filter": [],
            "hosts": [],
        }

    def seed_default_dns_if_empty(self):
        now = self._now()
        with self._connect() as conn:
            if conn.execute("SELECT COUNT(*) AS cnt FROM dns_config WHERE id = 1").fetchone()["cnt"] == 0:
                conn.execute(
                    "INSERT INTO dns_config (id, config_json, updated_at) VALUES (1, ?, ?)",
                    (json.dumps(self.default_dns_config(), ensure_ascii=False), now),
                )

    def get_dns_config(self):
        base = self.default_dns_config()
        with self._connect() as conn:
            row = conn.execute("SELECT config_json FROM dns_config WHERE id = 1").fetchone()
            if row:
                try:
                    loaded = json.loads(row["config_json"])
                    if isinstance(loaded, dict):
                        base.update(loaded)
                except Exception:
                    pass
        return base

    def set_dns_config(self, cfg):
        merged = self.default_dns_config()
        if isinstance(cfg, dict):
            merged.update(cfg)
        now = self._now()
        with self._connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO dns_config (id, config_json, updated_at) VALUES (1, ?, ?)",
                (json.dumps(merged, ensure_ascii=False), now),
            )
        return merged

    def list_node_profiles(self):
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM node_profiles").fetchall()
            out = {}
            for r in rows:
                item = dict(r)
                item["manual_override"] = bool(item["manual_override"])
                if item["is_hosting"] is not None:
                    item["is_hosting"] = bool(item["is_hosting"])
                try:
                    item["unlock"] = json.loads(item.pop("unlock_json", "{}") or "{}")
                except Exception:
                    item["unlock"] = {}
                out[item["node_key"]] = item
            return out

    def upsert_node_profile(self, node_key, fields):
        now = self._now()
        with self._connect() as conn:
            existing = conn.execute("SELECT * FROM node_profiles WHERE node_key = ?", (node_key,)).fetchone()
            base = dict(existing) if existing else {
                "node_key": node_key,
                "provider_slug": "",
                "node_name": "",
                "ip_type": "",
                "line_type": "",
                "multiplier": None,
                "exit_ip": "",
                "isp": "",
                "asn": "",
                "is_hosting": None,
                "country": "",
                "manual_override": 0,
                "unlock_json": "{}",
                "unlock_checked_at": "",
            }
            for k in ("provider_slug", "node_name", "ip_type", "line_type", "exit_ip", "isp", "asn", "country", "unlock_checked_at"):
                if k in fields:
                    base[k] = str(fields[k] or "")
            if "unlock" in fields and isinstance(fields["unlock"], dict):
                base["unlock_json"] = json.dumps(fields["unlock"], ensure_ascii=False)
                base["unlock_checked_at"] = now
            if "multiplier" in fields:
                base["multiplier"] = float(fields["multiplier"]) if fields["multiplier"] not in (None, "") else None
            if "is_hosting" in fields:
                base["is_hosting"] = (1 if fields["is_hosting"] else 0) if fields["is_hosting"] is not None else None
            if "manual_override" in fields:
                base["manual_override"] = 1 if fields["manual_override"] else 0

            conn.execute(
                """
                INSERT OR REPLACE INTO node_profiles
                (node_key, provider_slug, node_name, ip_type, line_type, multiplier,
                 exit_ip, isp, asn, is_hosting, country, manual_override, unlock_json, unlock_checked_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    node_key,
                    base["provider_slug"],
                    base["node_name"],
                    base["ip_type"],
                    base["line_type"],
                    base["multiplier"],
                    base["exit_ip"],
                    base["isp"],
                    base["asn"],
                    base["is_hosting"],
                    base["country"],
                    base["manual_override"],
                    base.get("unlock_json", "{}"),
                    base.get("unlock_checked_at", ""),
                    now,
                ),
            )
            row = conn.execute("SELECT * FROM node_profiles WHERE node_key = ?", (node_key,)).fetchone()
            res = dict(row)
            res["manual_override"] = bool(res["manual_override"])
            if res["is_hosting"] is not None:
                res["is_hosting"] = bool(res["is_hosting"])
            try:
                res["unlock"] = json.loads(res.pop("unlock_json", "{}") or "{}")
            except Exception:
                res["unlock"] = {}
            return res

    # ---------- 局域网设备与设备级分流 ----------
    def list_devices(self):
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM devices ORDER BY last_seen_at DESC, ip ASC").fetchall()
            return [dict(r) for r in rows]

    def upsert_device(self, ip, alias="", category="other", mac="", policy_override=""):
        now = self._now()
        with self._connect() as conn:
            existing = conn.execute("SELECT * FROM devices WHERE ip = ?", (ip,)).fetchone()
            first_seen = existing["first_seen_at"] if existing else now
            last_seen = existing["last_seen_at"] if existing else now
            conn.execute(
                """
                INSERT OR REPLACE INTO devices
                (ip, alias, category, mac, policy_override, first_seen_at, last_seen_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (ip, alias, category or "other", mac or "", policy_override or "", first_seen, last_seen, now),
            )
            row = conn.execute("SELECT * FROM devices WHERE ip = ?", (ip,)).fetchone()
            return dict(row)

    def delete_device(self, ip):
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM devices WHERE ip = ?", (ip,))
            return cur.rowcount > 0

    # ---------- 异常流量哨兵 ----------
    @staticmethod
    def default_sentinel_config():
        return {
            "enabled": True,
            "notify_new_device": True,
            "traffic_spike_mb": 500,
            "adblock_burst_threshold": 50,
        }

    def seed_default_sentinel_if_empty(self):
        now = self._now()
        with self._connect() as conn:
            if conn.execute("SELECT COUNT(*) AS cnt FROM sentinel_config WHERE id = 1").fetchone()["cnt"] == 0:
                conn.execute(
                    "INSERT INTO sentinel_config (id, config_json, updated_at) VALUES (1, ?, ?)",
                    (json.dumps(self.default_sentinel_config(), ensure_ascii=False), now),
                )

    def get_sentinel_config(self):
        base = self.default_sentinel_config()
        with self._connect() as conn:
            row = conn.execute("SELECT config_json FROM sentinel_config WHERE id = 1").fetchone()
            if row:
                try:
                    loaded = json.loads(row["config_json"])
                    if isinstance(loaded, dict):
                        base.update(loaded)
                except Exception:
                    pass
        return base

    def set_sentinel_config(self, cfg):
        merged = self.default_sentinel_config()
        if isinstance(cfg, dict):
            merged.update(cfg)
        now = self._now()
        with self._connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO sentinel_config (id, config_json, updated_at) VALUES (1, ?, ?)",
                (json.dumps(merged, ensure_ascii=False), now),
            )
        return merged

    def add_sentinel_event(self, event_type, severity, source_ip, title, detail):
        now = self._now()
        with self._connect() as conn:
            # 1 小时内同类型同设备不重复刷屏
            cutoff = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(time.time() - 3600))
            dup = conn.execute(
                "SELECT id FROM sentinel_events WHERE event_type = ? AND source_ip = ? AND created_at >= ? LIMIT 1",
                (event_type, source_ip, cutoff),
            ).fetchone()
            if dup:
                return False
            conn.execute(
                """
                INSERT INTO sentinel_events (event_type, severity, source_ip, title, detail, acknowledged, created_at)
                VALUES (?, ?, ?, ?, ?, 0, ?)
                """,
                (event_type, severity, source_ip, title, detail, now),
            )
            conn.execute(
                "DELETE FROM sentinel_events WHERE id NOT IN (SELECT id FROM sentinel_events ORDER BY id DESC LIMIT 100)"
            )
            return True

    def list_sentinel_events(self, limit=50):
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM sentinel_events ORDER BY id DESC LIMIT ?", (int(limit),)
            ).fetchall()
            out = []
            for r in rows:
                item = dict(r)
                item["acknowledged"] = bool(item["acknowledged"])
                out.append(item)
            return out

    def ack_all_sentinel_events(self):
        with self._connect() as conn:
            conn.execute("UPDATE sentinel_events SET acknowledged = 1 WHERE acknowledged = 0")

    # ---------- 智能路径竞速与评分建模 ----------
    def seed_default_smart_domains_if_empty(self):
        now = self._now()
        defaults = [
            ("github.com", "代码托管与开源仓库（典型灰区）"),
            ("cdn.jsdelivr.net", "开源静态资源 CDN"),
            ("registry.npmjs.org", "Node.js npm 镜像源"),
            ("pypi.org", "Python 包索引"),
            ("hub.docker.com", "Docker 镜像仓库"),
            ("store.steampowered.com", "Steam 商店与社区"),
            ("apple.com", "Apple 官网与更新服务"),
            ("notion.so", "Notion 在线文档"),
        ]
        with self._connect() as conn:
            if conn.execute("SELECT COUNT(*) AS cnt FROM smart_watch_domains").fetchone()["cnt"] == 0:
                conn.executemany(
                    "INSERT OR IGNORE INTO smart_watch_domains (domain, note, created_at) VALUES (?, ?, ?)",
                    [(d, n, now) for d, n in defaults],
                )

    def list_smart_domains(self):
        with self._connect() as conn:
            rows = conn.execute("SELECT domain, note, created_at FROM smart_watch_domains ORDER BY created_at ASC, domain ASC").fetchall()
            return [dict(r) for r in rows]

    def add_smart_domain(self, domain, note=""):
        now = self._now()
        with self._connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO smart_watch_domains (domain, note, created_at) VALUES (?, ?, ?)",
                (domain.lower().strip(), note or "", now),
            )

    def delete_smart_domain(self, domain):
        with self._connect() as conn:
            conn.execute("DELETE FROM smart_watch_domains WHERE domain = ?", (domain.lower().strip(),))
            conn.execute("DELETE FROM path_probes WHERE domain = ?", (domain.lower().strip(),))

    def record_path_probe(self, domain, path_name, ok, http_code, ttfb_ms):
        now = self._now()
        hour = int(time.strftime("%H"))
        is_peak = 1 if (20 <= hour <= 23) else 0
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO path_probes (domain, path_name, ok, http_code, ttfb_ms, is_peak, probed_at)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (domain.lower().strip(), path_name, 1 if ok else 0, str(http_code or ""), int(ttfb_ms or 0), is_peak, now),
            )
            conn.execute(
                "DELETE FROM path_probes WHERE id NOT IN (SELECT id FROM path_probes ORDER BY id DESC LIMIT 2000)"
            )

    def compute_smart_overview(self, current_rule_resolver=None):
        """基于历史探测数据与成本感知模型计算每个观测域名的最优路径与是否需要机场。"""
        domains = self.list_smart_domains()
        watch_set = {d["domain"] for d in domains}

        with self._connect() as conn:
            probe_rows = conn.execute(
                "SELECT domain, path_name, ok, ttfb_ms, is_peak, probed_at FROM path_probes ORDER BY id DESC LIMIT 1500"
            ).fetchall()
            # 统计近期每个根域名的历史流量，用于估算省流与挖掘高频灰区域名
            rec_rows = conn.execute(
                "SELECT host, upload, download, policy FROM proxy_records WHERE host != ''"
            ).fetchall()

        site_traffic = {}
        for r in rec_rows:
            root = self._extract_root_site(r["host"], "")
            if not root or root.endswith((".lan", ".local")):
                continue
            if root not in site_traffic:
                site_traffic[root] = {"domain": root, "bytes": 0, "count": 0, "policy": r["policy"] or ""}
            site_traffic[root]["bytes"] += int(r["upload"] or 0) + int(r["download"] or 0)
            site_traffic[root]["count"] += 1

        # 按 (domain, path_name) 收集最近 10 次探测
        grouped = {}
        for pr in probe_rows:
            key = (pr["domain"], pr["path_name"])
            lst = grouped.setdefault(key, [])
            if len(lst) < 10:
                lst.append(dict(pr))

        items = []
        recommendations = []

        for d_obj in domains:
            dom = d_obj["domain"]
            path_stats = []
            for (g_dom, p_name), samples in grouped.items():
                if g_dom != dom:
                    continue
                total_n = len(samples)
                ok_samples = [s for s in samples if s["ok"]]
                success_rate = len(ok_samples) / float(total_n) if total_n else 0.0
                ttfb_vals = [int(s["ttfb_ms"]) for s in ok_samples if int(s["ttfb_ms"]) > 0]
                avg_ttfb = int(round(sum(ttfb_vals) / float(len(ttfb_vals)))) if ttfb_vals else 0
                if len(ttfb_vals) >= 2:
                    mean_v = sum(ttfb_vals) / float(len(ttfb_vals))
                    variance = sum((x - mean_v) ** 2 for x in ttfb_vals) / float(len(ttfb_vals))
                    jitter = int(round(variance ** 0.5))
                else:
                    jitter = 0

                # 成本感知门槛：直连无代理成本惩罚，代理路径附加 35ms 等效门槛（优先省流）
                cost_penalty = 0 if p_name == "DIRECT" else 35
                if success_rate == 0:
                    score = 0.0
                else:
                    raw_score = 100.0 * success_rate - (avg_ttfb + cost_penalty) / 8.0 - jitter / 12.0
                    score = round(max(1.0, min(100.0, raw_score)), 1)

                path_stats.append(
                    {
                        "path": p_name,
                        "samples": total_n,
                        "success_rate": round(success_rate * 100, 1),
                        "avg_ttfb_ms": avg_ttfb,
                        "jitter_ms": jitter,
                        "score": score,
                        "last_probed_at": samples[0]["probed_at"],
                    }
                )

            path_stats.sort(key=lambda x: (-x["score"], x["avg_ttfb_ms"] or 99999))
            direct_stat = next((p for p in path_stats if p["path"] == "DIRECT"), None)
            best_proxy = next((p for p in path_stats if p["path"] != "DIRECT" and p["score"] > 0), None)

            needs_proxy = None
            recommended_policy = ""
            reason = "尚未执行竞速探测"

            if path_stats:
                best = path_stats[0]
                if direct_stat and direct_stat["success_rate"] >= 90 and (
                    not best_proxy or direct_stat["score"] >= best_proxy["score"]
                ):
                    needs_proxy = False
                    recommended_policy = "DIRECT"
                    if best_proxy:
                        reason = "直连可用率 {}% ({}ms)，综合优于最优代理 {} ({}ms)，无需走机场且节省流量".format(
                            direct_stat["success_rate"], direct_stat["avg_ttfb_ms"], best_proxy["path"], best_proxy["avg_ttfb_ms"]
                        )
                    else:
                        reason = "直连可用率 {}% ({}ms)，可直接直连".format(
                            direct_stat["success_rate"], direct_stat["avg_ttfb_ms"]
                        )
                elif best["score"] > 0:
                    needs_proxy = best["path"] != "DIRECT"
                    recommended_policy = best["path"]
                    if direct_stat and direct_stat["success_rate"] < 50:
                        reason = "直连不可达或丢包严重（可用率 {}%），推荐经 {} ({}ms) 转发".format(
                            direct_stat["success_rate"], best["path"], best["avg_ttfb_ms"]
                        )
                    else:
                        reason = "{} 综合评分最高（{}分，{}ms），显著优于直连".format(
                            best["path"], best["score"], best["avg_ttfb_ms"]
                        )
                else:
                    reason = "所有路径均超时或不可达"

            current_policy = current_rule_resolver(dom) if current_rule_resolver else ""
            can_optimize = bool(recommended_policy and current_policy and recommended_policy != current_policy)
            traffic_bytes = (site_traffic.get(dom) or {}).get("bytes", 0)

            entry = {
                "domain": dom,
                "note": d_obj["note"],
                "paths": path_stats,
                "direct": direct_stat,
                "best_proxy": best_proxy,
                "needs_proxy": needs_proxy,
                "recommended_policy": recommended_policy,
                "current_policy": current_policy,
                "can_optimize": can_optimize,
                "reason": reason,
                "recent_bytes": traffic_bytes,
            }
            items.append(entry)
            if can_optimize:
                recommendations.append(entry)

        discovered = sorted(
            [v for k, v in site_traffic.items() if k not in watch_set],
            key=lambda x: (x["count"], x["bytes"]),
            reverse=True,
        )[:12]

        return {
            "domains": items,
            "recommendations": recommendations,
            "discovered": discovered,
        }

    @staticmethod
    def _classify_service_provider(host, rule_payload):
        h = (host or "").lower()
        rp = (rule_payload or "").lower()
        if any(k in h for k in ("googlevideo.com", "youtube.com", "ytimg.com", "youtu.be")) or "youtube" in rp:
            return "YouTube"
        if any(k in h for k in ("openai.com", "chatgpt.com", "anthropic.com", "claude.ai", "oaiusercontent.com", "perplexity.ai", "gemini.google.com")) or rp in ("ai", "svc-ai"):
            return "AI 服务 (OpenAI/Claude)"
        if any(k in h for k in ("google.com", "googleapis.com", "gstatic.com", "googleusercontent.com", "gvt1.com", "gvt2.com", "ggpht.com", "android.com")) or "google" in rp:
            return "Google"
        if any(k in h for k in ("apple.com", "icloud.com", "mzstatic.com", "cdn-apple.com", "aaplimg.com")) or "apple" in rp:
            return "Apple"
        if any(k in h for k in ("github.com", "githubusercontent.com", "githubassets.com", "ghcr.io")) or "github" in rp:
            return "GitHub"
        if any(k in h for k in ("telegram.org", "t.me", "telesco.pe")) or "telegram" in rp:
            return "Telegram"
        if any(k in h for k in ("netflix.com", "nflxvideo.net", "nflxso.net", "nflxext.com")) or "netflix" in rp:
            return "Netflix"
        if any(k in h for k in ("microsoft.com", "msn.com", "office.com", "live.com", "windows.com", "azure.com", "bing.com", "msedge.net")):
            return "Microsoft"
        if any(k in h for k in ("qq.com", "wechat.com", "weixin.qq.com", "tencent.com", "qpic.cn", "myqcloud.com")):
            return "腾讯 / 微信"
        if any(k in h for k in ("bilibili.com", "bilivideo.com", "hdslb.com", "biliapi.net")):
            return "Bilibili"
        if any(k in h for k in ("douyin.com", "bytedance.com", "byteimg.com", "toutiao.com", "tiktok.com", "snssdk.com")):
            return "字节跳动 / 抖音"
        if any(k in h for k in ("aliyun.com", "alicdn.com", "taobao.com", "tmall.com", "alipay.com", "alibaba.com")):
            return "阿里 / 淘宝"
        if any(k in h for k in ("cloudflare.com", "cloudflareinsights.com", "cf-ipfs.com")):
            return "Cloudflare"
        if any(k in h for k in ("amazonaws.com", "cloudfront.net", "amazon.com")):
            return "Amazon / AWS"
        if any(k in h for k in ("twitter.com", "x.com", "twimg.com")):
            return "X (Twitter)"
        if any(k in h for k in ("spotify.com", "scdn.co")):
            return "Spotify"
        if not h:
            return "直连 IP / 无域名"
        return "其他网站"

    @staticmethod
    def _extract_root_site(host, dest_ip):
        if not host:
            return dest_ip or "-"
        parts = host.lower().strip(".").split(".")
        if len(parts) <= 2:
            return host.lower()
        # 处理常见二级公共后缀（如 .co.jp / .com.cn）
        if parts[-2] in ("com", "co", "net", "org", "gov", "edu") and len(parts[-1]) == 2 and len(parts) >= 3:
            return ".".join(parts[-3:])
        return ".".join(parts[-2:])

    def get_traffic_analytics(self, hours=0):
        """基于 SQLite proxy_records 聚合流量统计：服务商分布、Top 网站、设备排行、策略与节点负载。"""
        where = ""
        params = []
        if hours and int(hours) > 0:
            cutoff = time.strftime("%Y-%m-%d %H:%M:%S", time.localtime(time.time() - int(hours) * 3600))
            where = "WHERE last_seen_at >= ?"
            params.append(cutoff)

        with self._connect() as conn:
            dev_map = {
                row["ip"]: {"alias": row["alias"], "category": row["category"]}
                for row in conn.execute("SELECT ip, alias, category FROM devices").fetchall()
            }
            rows = conn.execute(
                "SELECT source_ip, host, destination_ip, rule, rule_payload, chains_json, policy, upload, download, active FROM proxy_records {}".format(where),
                params,
            ).fetchall()

        total_up = 0
        total_down = 0
        direct_bytes = 0
        proxy_bytes = 0
        active_count = 0

        by_provider = {}
        by_site = {}
        by_device = {}
        by_policy = {}
        by_node = {}

        def add_bucket(store, key, up, down, extra=None):
            if key not in store:
                store[key] = {"name": key, "upload": 0, "download": 0, "total": 0, "count": 0}
                if extra:
                    store[key].update(extra)
            b = store[key]
            b["upload"] += up
            b["download"] += down
            b["total"] += up + down
            b["count"] += 1

        for r in rows:
            up = int(r["upload"] or 0)
            down = int(r["download"] or 0)
            tot = up + down
            total_up += up
            total_down += down
            if r["active"]:
                active_count += 1

            pol = r["policy"] or "DIRECT"
            if pol.upper() == "DIRECT":
                direct_bytes += tot
            else:
                proxy_bytes += tot

            prov = self._classify_service_provider(r["host"], r["rule_payload"])
            add_bucket(by_provider, prov, up, down)

            site = self._extract_root_site(r["host"], r["destination_ip"])
            add_bucket(by_site, site, up, down, {"provider": prov, "policy": pol})

            dev = r["source_ip"] or "unknown"
            dinfo = dev_map.get(dev) or {}
            add_bucket(by_device, dev, up, down, {"alias": dinfo.get("alias", ""), "category": dinfo.get("category", "other")})
            if pol.upper() != "DIRECT":
                by_device[dev]["proxy_bytes"] = by_device[dev].get("proxy_bytes", 0) + tot

            add_bucket(by_policy, pol, up, down)

            try:
                chains = json.loads(r["chains_json"] or "[]")
            except Exception:
                chains = []
            node_name = chains[0] if chains else pol
            add_bucket(by_node, node_name, up, down, {"policy": pol})

        def top_list(store, limit=15):
            return sorted(store.values(), key=lambda x: x["total"], reverse=True)[:limit]

        return {
            "summary": {
                "total_upload": total_up,
                "total_download": total_down,
                "total_bytes": total_up + total_down,
                "direct_bytes": direct_bytes,
                "proxy_bytes": proxy_bytes,
                "connection_count": len(rows),
                "active_count": active_count,
                "device_count": len(by_device),
            },
            "providers": top_list(by_provider, 15),
            "sites": top_list(by_site, 20),
            "devices": top_list(by_device, 20),
            "policies": top_list(by_policy, 15),
            "nodes": top_list(by_node, 15),
        }

    def seed_default_routing_if_empty(self, force=False):
        """预置业内成熟（ACL4SSR / MetaCubeX）的区域转发组与业务服务分流规则。"""
        now = self._now()
        default_regions = [
            ("🇭🇰 香港", "url-test", r"(?i)(港|HK|Hong\s?Kong|🇭🇰)", "[]", 50, 300, 1, 10),
            ("🇯🇵 日本", "url-test", r"(?i)(日|JP|Japan|东京|大阪|Tokyo|Osaka|🇯🇵)", "[]", 50, 300, 1, 20),
            ("🇸🇬 新加坡", "url-test", r"(?i)(新|SG|Singapore|狮城|🇸🇬)", "[]", 50, 300, 1, 30),
            ("🇺🇸 美国", "url-test", r"(?i)(美|US|United\s?States|America|洛杉矶|硅谷|圣何塞|🇺🇸)", "[]", 50, 300, 1, 40),
            ("🇹🇼 台湾", "url-test", r"(?i)(台|TW|Taiwan|台北|新北|🇹🇼)", "[]", 50, 300, 1, 50),
            ("🇪🇺 欧洲", "fallback", r"(?i)(英|UK|德|DE|法|FR|荷|NL|欧洲|Europe|London|Frankfurt|🇬🇧|🇩🇪|🇫🇷|🇳🇱)", "[]", 50, 300, 0, 60),
        ]
        default_services = [
            ("ai", "AI 服务", "OpenAI / Claude / Gemini / Copilot 等 AI 平台", "geosite/category-ai-%21cn.mrs", "", "🇺🇸 美国", 1, 10),
            ("youtube", "YouTube", "YouTube 视频与音乐流媒体", "geosite/youtube.mrs", "", "Proxy", 1, 20),
            ("netflix", "Netflix", "Netflix 影视流媒体（建议选新加坡/香港/美国）", "geosite/netflix.mrs", "", "🇸🇬 新加坡", 1, 30),
            ("telegram", "Telegram", "Telegram 即时通讯（含域名与 IP 段）", "geosite/telegram.mrs", "geoip/telegram.mrs", "🇸🇬 新加坡", 1, 40),
            ("github", "GitHub", "GitHub 代码托管与开发资源", "geosite/github.mrs", "", "Proxy", 1, 50),
            ("google", "Google", "Google 搜索、Drive、Cloud 等服务", "geosite/google.mrs", "", "Proxy", 1, 60),
            ("apple", "Apple", "Apple App Store / iCloud（默认直连，按需改代理）", "geosite/apple.mrs", "", "DIRECT", 1, 70),
        ]

        with self._connect() as conn:
            if force:
                conn.execute("DELETE FROM region_groups")
                conn.execute("DELETE FROM service_routes")

            if conn.execute("SELECT COUNT(*) AS cnt FROM region_groups").fetchone()["cnt"] == 0:
                conn.executemany(
                    """
                    INSERT INTO region_groups
                    (name, strategy, filter_regex, providers_json, tolerance, interval_sec, enabled, priority, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    [r + (now,) for r in default_regions],
                )

            if conn.execute("SELECT COUNT(*) AS cnt FROM service_routes").fetchone()["cnt"] == 0:
                conn.executemany(
                    """
                    INSERT INTO service_routes
                    (slug, name, description, ruleset_path, ruleset_ip_path, target, enabled, priority, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    [s + (now,) for s in default_services],
                )

    def get_settings(self):
        with self._connect() as conn:
            rows = conn.execute("SELECT key, value FROM settings").fetchall()
            return {row["key"]: row["value"] for row in rows}

    def set_settings(self, updates):
        if not updates:
            return
        now = self._now()
        with self._connect() as conn:
            conn.executemany(
                "INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)",
                [(k, str(v), now) for k, v in updates.items()],
            )

    def get_custom_rules(self):
        with self._connect() as conn:
            row = conn.execute("SELECT content FROM custom_rules WHERE id = 1").fetchone()
            return row["content"] if row else ""

    def set_custom_rules(self, content):
        now = self._now()
        with self._connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO custom_rules (id, content, updated_at) VALUES (1, ?, ?)",
                (content or "", now),
            )

    def list_subscriptions(self):
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM subscriptions ORDER BY priority ASC, id ASC"
            ).fetchall()
            out = []
            for r in rows:
                item = dict(r)
                item["enabled"] = bool(item["enabled"])
                if item["last_test_ok"] is not None:
                    item["last_test_ok"] = bool(item["last_test_ok"])
                out.append(item)
            return out

    def get_subscription(self, sub_id):
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM subscriptions WHERE id = ?", (sub_id,)).fetchone()
            if not row:
                return None
            item = dict(row)
            item["enabled"] = bool(item["enabled"])
            if item["last_test_ok"] is not None:
                item["last_test_ok"] = bool(item["last_test_ok"])
            return item

    def create_subscription(self, name, url, enabled=True, priority=100, fetch_mode="auto", fetch_proxy=""):
        now = self._now()
        with self._connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO subscriptions (slug, name, url, enabled, priority, fetch_mode, fetch_proxy, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                ("tmp_{}_{}".format(int(time.time()), os.getpid()), name, url, 1 if enabled else 0, int(priority), fetch_mode, fetch_proxy, now, now),
            )
            new_id = cur.lastrowid
            slug = "sub_{}".format(new_id)
            conn.execute("UPDATE subscriptions SET slug = ? WHERE id = ?", (slug, new_id))
        return self.get_subscription(new_id)

    def update_subscription(self, sub_id, fields):
        allowed = ("name", "url", "enabled", "priority", "fetch_mode", "fetch_proxy")
        sets = []
        params = []
        for k in allowed:
            if k in fields:
                val = fields[k]
                if k == "enabled":
                    val = 1 if val else 0
                elif k == "priority":
                    val = int(val)
                sets.append("{} = ?".format(k))
                params.append(val)
        if not sets:
            return self.get_subscription(sub_id)
        sets.append("updated_at = ?")
        params.append(self._now())
        params.append(sub_id)
        with self._connect() as conn:
            conn.execute("UPDATE subscriptions SET {} WHERE id = ?".format(", ".join(sets)), params)
        return self.get_subscription(sub_id)

    def delete_subscription(self, sub_id):
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM subscriptions WHERE id = ?", (sub_id,))
            return cur.rowcount > 0

    def update_subscription_test_result(self, sub_id, result):
        now = self._now()
        with self._connect() as conn:
            conn.execute(
                """
                UPDATE subscriptions
                SET last_test_ok = ?, last_test_ms = ?, last_node_count = ?, last_tested_at = ?
                WHERE id = ?
                """,
                (
                    1 if result.get("ok") else 0,
                    int(result.get("elapsed_ms", 0) or 0),
                    int(result.get("node_count", 0) or 0),
                    now,
                    sub_id,
                ),
            )
        return self.get_subscription(sub_id)

    def record_subscription_test(self, url, result):
        now = self._now()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT INTO subscription_tests
                (url, ok, via, http_code, elapsed_ms, size_bytes, node_count, node_types_json, error, tested_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    url,
                    1 if result.get("ok") else 0,
                    str(result.get("via", "")),
                    str(result.get("http_code", "")),
                    int(result.get("elapsed_ms", 0) or 0),
                    int(result.get("size_bytes", 0) or 0),
                    int(result.get("node_count", 0) or 0),
                    json.dumps(result.get("node_types", {}), ensure_ascii=False),
                    str(result.get("error", "")),
                    now,
                ),
            )
            conn.execute(
                "DELETE FROM subscription_tests WHERE id NOT IN (SELECT id FROM subscription_tests ORDER BY id DESC LIMIT 30)"
            )

    def list_subscription_tests(self, limit=10):
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT * FROM subscription_tests ORDER BY id DESC LIMIT ?", (limit,)
            ).fetchall()
            out = []
            for r in rows:
                item = dict(r)
                item["ok"] = bool(item["ok"])
                try:
                    item["node_types"] = json.loads(item.pop("node_types_json", "{}") or "{}")
                except Exception:
                    item["node_types"] = {}
                out.append(item)
            return out

    def record_audit_log(self, action, ok, elapsed_ms=0, output=""):
        now = self._now()
        with self._connect() as conn:
            conn.execute(
                "INSERT INTO audit_logs (action, ok, elapsed_ms, output, created_at) VALUES (?, ?, ?, ?, ?)",
                (action, 1 if ok else 0, int(elapsed_ms or 0), (output or "")[-8000:], now),
            )
            conn.execute(
                "DELETE FROM audit_logs WHERE id NOT IN (SELECT id FROM audit_logs ORDER BY id DESC LIMIT 50)"
            )

    def list_audit_logs(self, limit=20):
        with self._connect() as conn:
            rows = conn.execute(
                "SELECT id, action, ok, elapsed_ms, output, created_at FROM audit_logs ORDER BY id DESC LIMIT ?",
                (limit,),
            ).fetchall()
            out = []
            for r in rows:
                item = dict(r)
                item["ok"] = bool(item["ok"])
                out.append(item)
            return out

    def sync_connections(self, connections, max_rows=500):
        """将 mihomo /connections 实时快照同步至 SQLite proxy_records 表。"""
        now = self._now()
        active_ids = []
        with self._connect() as conn:
            for c in connections or []:
                cid = str(c.get("id", "")).strip()
                if not cid:
                    continue
                active_ids.append(cid)
                meta = c.get("metadata") or {}
                chains = c.get("chains") or []
                # mihomo chains 顺序通常为 [最终节点, ..., 顶级策略组]，最后一项通常是顶层策略（如 Proxy / AI / DIRECT）
                policy = str(chains[-1]) if chains else ""
                started = str(c.get("start", "") or now)
                if "T" in started:
                    started = started.replace("T", " ").split(".")[0].rstrip("Z")
                conn.execute(
                    """
                    INSERT INTO proxy_records (
                        conn_id, source_ip, source_port, host, destination_ip, destination_port,
                        network, inbound_type, rule, rule_payload, chains_json, policy,
                        upload, download, active, started_at, last_seen_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
                    ON CONFLICT(conn_id) DO UPDATE SET
                        upload = excluded.upload,
                        download = excluded.download,
                        active = 1,
                        last_seen_at = excluded.last_seen_at
                    """,
                    (
                        cid,
                        str(meta.get("sourceIP", "") or ""),
                        str(meta.get("sourcePort", "") or ""),
                        str(meta.get("host", "") or ""),
                        str(meta.get("destinationIP", "") or ""),
                        str(meta.get("destinationPort", "") or ""),
                        str(meta.get("network", "") or ""),
                        str(meta.get("type", "") or ""),
                        str(c.get("rule", "") or ""),
                        str(c.get("rulePayload", "") or ""),
                        json.dumps(chains, ensure_ascii=False),
                        policy,
                        int(c.get("upload", 0) or 0),
                        int(c.get("download", 0) or 0),
                        started,
                        now,
                    ),
                )

            if active_ids:
                placeholders = ",".join("?" for _ in active_ids)
                conn.execute(
                    "UPDATE proxy_records SET active = 0 WHERE active = 1 AND conn_id NOT IN ({})".format(placeholders),
                    active_ids,
                )
            else:
                conn.execute("UPDATE proxy_records SET active = 0 WHERE active = 1")

            # 自动发现局域网新设备并更新 last_seen_at
            seen_ips = set()
            for c in connections or []:
                sip = str((c.get("metadata") or {}).get("sourceIP", "") or "").strip()
                if sip and sip not in ("127.0.0.1", "::1") and not sip.startswith("198.18."):
                    seen_ips.add(sip)
            if seen_ips:
                had_devices = conn.execute("SELECT COUNT(*) AS cnt FROM devices").fetchone()["cnt"] > 0
                for sip in seen_ips:
                    row_d = conn.execute("SELECT ip FROM devices WHERE ip = ?", (sip,)).fetchone()
                    if row_d:
                        conn.execute("UPDATE devices SET last_seen_at = ? WHERE ip = ?", (now, sip))
                    else:
                        conn.execute(
                            """
                            INSERT INTO devices (ip, alias, category, mac, policy_override, first_seen_at, last_seen_at, updated_at)
                            VALUES (?, '', 'other', '', '', ?, ?, ?)
                            """,
                            (sip, now, now, now),
                        )
                        if had_devices:
                            conn.execute(
                                """
                                INSERT INTO sentinel_events (event_type, severity, source_ip, title, detail, acknowledged, created_at)
                                VALUES ('new_device', 'info', ?, ?, ?, 0, ?)
                                """,
                                (
                                    sip,
                                    "发现新设备接入旁路由: {}".format(sip),
                                    "设备 {} 首次经过 Slipstream 代理，可在「设备与守护」为其命名或设置独立分流策略。".format(sip),
                                    now,
                                ),
                            )

            conn.execute(
                """
                DELETE FROM proxy_records
                WHERE conn_id NOT IN (
                    SELECT conn_id FROM proxy_records ORDER BY active DESC, last_seen_at DESC LIMIT ?
                )
                """,
                (int(max_rows),),
            )

    def list_proxy_records(self, query="", source_ip="", policy="", active_only=False, limit=200):
        clauses = []
        params = []
        if source_ip:
            clauses.append("source_ip = ?")
            params.append(source_ip)
        if policy:
            clauses.append("LOWER(policy) = LOWER(?)")
            params.append(policy)
        if active_only:
            clauses.append("active = 1")
        if query:
            like = "%{}%".format(query)
            clauses.append(
                "(host LIKE ? OR destination_ip LIKE ? OR source_ip LIKE ? OR rule LIKE ? OR rule_payload LIKE ? OR chains_json LIKE ?)"
            )
            params.extend([like, like, like, like, like, like])

        where = ("WHERE " + " AND ".join(clauses)) if clauses else ""
        sql = "SELECT * FROM proxy_records {} ORDER BY active DESC, last_seen_at DESC LIMIT ?".format(where)
        params.append(int(limit))

        with self._connect() as conn:
            dev_map = {
                row["ip"]: {"alias": row["alias"], "category": row["category"]}
                for row in conn.execute("SELECT ip, alias, category FROM devices").fetchall()
            }
            rows = conn.execute(sql, params).fetchall()
            records = []
            for r in rows:
                item = dict(r)
                item["active"] = bool(item["active"])
                dinfo = dev_map.get(item.get("source_ip", "")) or {}
                item["device_alias"] = dinfo.get("alias", "")
                item["device_category"] = dinfo.get("category", "other")
                try:
                    item["chains"] = json.loads(item.pop("chains_json", "[]") or "[]")
                except Exception:
                    item["chains"] = []
                records.append(item)

            sources = [
                row["source_ip"]
                for row in conn.execute(
                    "SELECT DISTINCT source_ip FROM proxy_records WHERE source_ip != '' ORDER BY source_ip ASC"
                ).fetchall()
            ]
            stats_row = conn.execute(
                "SELECT COUNT(*) AS total, SUM(CASE WHEN active=1 THEN 1 ELSE 0 END) AS active_count, COALESCE(SUM(upload),0) AS total_up, COALESCE(SUM(download),0) AS total_down FROM proxy_records"
            ).fetchone()
            return {
                "records": records,
                "sources": sources,
                "stats": {
                    "total": int(stats_row["total"] or 0),
                    "active_count": int(stats_row["active_count"] or 0),
                    "total_upload": int(stats_row["total_up"] or 0),
                    "total_download": int(stats_row["total_down"] or 0),
                    "source_count": len(sources),
                },
            }

    def clear_proxy_records(self):
        with self._connect() as conn:
            conn.execute("DELETE FROM proxy_records")

    def list_region_groups(self):
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM region_groups ORDER BY priority ASC, id ASC").fetchall()
            out = []
            for r in rows:
                item = dict(r)
                item["enabled"] = bool(item["enabled"])
                try:
                    item["providers"] = json.loads(item.pop("providers_json", "[]") or "[]")
                except Exception:
                    item["providers"] = []
                out.append(item)
            return out

    def create_region_group(
        self,
        name,
        strategy="url-test",
        filter_regex="",
        providers=None,
        tolerance=50,
        interval_sec=300,
        enabled=True,
        priority=100,
        ip_type_filter="any",
        line_type_filter="any",
        max_multiplier=None,
        custom_exclude="",
    ):
        now = self._now()
        with self._connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO region_groups
                (name, strategy, filter_regex, providers_json, tolerance, interval_sec, enabled, priority,
                 ip_type_filter, line_type_filter, max_multiplier, custom_exclude, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    name,
                    strategy,
                    filter_regex,
                    json.dumps(providers or [], ensure_ascii=False),
                    int(tolerance),
                    int(interval_sec),
                    1 if enabled else 0,
                    int(priority),
                    ip_type_filter or "any",
                    line_type_filter or "any",
                    float(max_multiplier) if max_multiplier not in (None, "") else None,
                    custom_exclude or "",
                    now,
                ),
            )
            rid = cur.lastrowid
        return self.get_region_group(rid)

    def get_region_group(self, rid):
        with self._connect() as conn:
            r = conn.execute("SELECT * FROM region_groups WHERE id = ?", (rid,)).fetchone()
            if not r:
                return None
            item = dict(r)
            item["enabled"] = bool(item["enabled"])
            try:
                item["providers"] = json.loads(item.pop("providers_json", "[]") or "[]")
            except Exception:
                item["providers"] = []
            return item

    def update_region_group(self, rid, fields):
        sets = []
        params = []
        mapping = {
            "name": "name",
            "strategy": "strategy",
            "filter_regex": "filter_regex",
            "tolerance": "tolerance",
            "interval_sec": "interval_sec",
            "enabled": "enabled",
            "priority": "priority",
            "ip_type_filter": "ip_type_filter",
            "line_type_filter": "line_type_filter",
            "max_multiplier": "max_multiplier",
            "custom_exclude": "custom_exclude",
        }
        for k, col in mapping.items():
            if k in fields:
                v = fields[k]
                if k == "enabled":
                    v = 1 if v else 0
                elif k in ("tolerance", "interval_sec", "priority"):
                    v = int(v)
                elif k == "max_multiplier":
                    v = float(v) if v not in (None, "") else None
                sets.append("{} = ?".format(col))
                params.append(v)
        if "providers" in fields:
            sets.append("providers_json = ?")
            params.append(json.dumps(fields["providers"] or [], ensure_ascii=False))
        if not sets:
            return self.get_region_group(rid)
        sets.append("updated_at = ?")
        params.append(self._now())
        params.append(rid)
        with self._connect() as conn:
            conn.execute("UPDATE region_groups SET {} WHERE id = ?".format(", ".join(sets)), params)
        return self.get_region_group(rid)

    def delete_region_group(self, rid):
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM region_groups WHERE id = ?", (rid,))
            return cur.rowcount > 0

    def list_service_routes(self):
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM service_routes ORDER BY priority ASC, id ASC").fetchall()
            out = []
            for r in rows:
                item = dict(r)
                item["enabled"] = bool(item["enabled"])
                out.append(item)
            return out

    def get_service_route(self, sid):
        with self._connect() as conn:
            r = conn.execute("SELECT * FROM service_routes WHERE id = ?", (sid,)).fetchone()
            if not r:
                return None
            item = dict(r)
            item["enabled"] = bool(item["enabled"])
            return item

    def update_service_route(self, sid, fields):
        allowed = ("name", "description", "ruleset_path", "ruleset_ip_path", "target", "enabled", "priority")
        sets = []
        params = []
        for k in allowed:
            if k in fields:
                v = fields[k]
                if k == "enabled":
                    v = 1 if v else 0
                elif k == "priority":
                    v = int(v)
                sets.append("{} = ?".format(k))
                params.append(v)
        if not sets:
            return self.get_service_route(sid)
        sets.append("updated_at = ?")
        params.append(self._now())
        params.append(sid)
        with self._connect() as conn:
            conn.execute("UPDATE service_routes SET {} WHERE id = ?".format(", ".join(sets)), params)
        return self.get_service_route(sid)

    # ========================
    # 内网域名反代 (Caddy + Split-Horizon DNS)
    # ========================
    def get_ingress_config(self):
        with self._connect() as conn:
            row = conn.execute("SELECT * FROM ingress_config WHERE id = 1").fetchone()
            if not row:
                return {
                    "enabled": False,
                    "tls_mode": "cloudflare",
                    "cf_api_token": "",
                    "acme_email": "",
                    "listen_ip": "",
                    "updated_at": "",
                }
            item = dict(row)
            item["enabled"] = bool(item["enabled"])
            item.pop("id", None)
            return item

    def set_ingress_config(self, cfg):
        cur = self.get_ingress_config()
        enabled = bool(cfg["enabled"]) if "enabled" in cfg else cur["enabled"]
        tls_mode = str(cfg.get("tls_mode", cur["tls_mode"]) or "cloudflare").strip()
        if tls_mode not in ("cloudflare", "internal", "http"):
            tls_mode = "cloudflare"
        cf_api_token = cur["cf_api_token"]
        if "cf_api_token" in cfg and cfg["cf_api_token"] is not None:
            cf_api_token = str(cfg["cf_api_token"]).strip()
        acme_email = str(cfg.get("acme_email", cur["acme_email"]) or "").strip()
        listen_ip = str(cfg.get("listen_ip", cur["listen_ip"]) or "").strip()
        now = self._now()
        with self._connect() as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO ingress_config
                (id, enabled, tls_mode, cf_api_token, acme_email, listen_ip, updated_at)
                VALUES (1, ?, ?, ?, ?, ?, ?)
                """,
                (1 if enabled else 0, tls_mode, cf_api_token, acme_email, listen_ip, now),
            )
        return self.get_ingress_config()

    def list_ingress_routes(self):
        with self._connect() as conn:
            rows = conn.execute("SELECT * FROM ingress_routes ORDER BY id ASC").fetchall()
            out = []
            for r in rows:
                item = dict(r)
                item["enabled"] = bool(item["enabled"])
                item["insecure_skip_verify"] = bool(item["insecure_skip_verify"])
                item["websocket"] = bool(item["websocket"])
                out.append(item)
            return out

    def get_ingress_route(self, rid):
        with self._connect() as conn:
            r = conn.execute("SELECT * FROM ingress_routes WHERE id = ?", (rid,)).fetchone()
            if not r:
                return None
            item = dict(r)
            item["enabled"] = bool(item["enabled"])
            item["insecure_skip_verify"] = bool(item["insecure_skip_verify"])
            item["websocket"] = bool(item["websocket"])
            return item

    def create_ingress_route(
        self,
        domain,
        upstream,
        tls_mode="inherit",
        insecure_skip_verify=False,
        websocket=True,
        enabled=True,
        note="",
    ):
        now = self._now()
        with self._connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO ingress_routes
                (domain, upstream, tls_mode, insecure_skip_verify, websocket, enabled, note, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    domain.lower().strip(),
                    upstream.strip(),
                    tls_mode or "inherit",
                    1 if insecure_skip_verify else 0,
                    1 if websocket else 0,
                    1 if enabled else 0,
                    note or "",
                    now,
                ),
            )
            rid = cur.lastrowid
        return self.get_ingress_route(rid)

    def update_ingress_route(self, rid, fields):
        allowed = ("domain", "upstream", "tls_mode", "insecure_skip_verify", "websocket", "enabled", "note")
        sets = []
        params = []
        for k in allowed:
            if k in fields:
                v = fields[k]
                if k in ("enabled", "insecure_skip_verify", "websocket"):
                    v = 1 if v else 0
                elif k == "domain":
                    v = str(v).lower().strip()
                else:
                    v = str(v).strip()
                sets.append("{} = ?".format(k))
                params.append(v)
        if not sets:
            return self.get_ingress_route(rid)
        sets.append("updated_at = ?")
        params.append(self._now())
        params.append(rid)
        with self._connect() as conn:
            conn.execute("UPDATE ingress_routes SET {} WHERE id = ?".format(", ".join(sets)), params)
        return self.get_ingress_route(rid)

    def delete_ingress_route(self, rid):
        with self._connect() as conn:
            cur = conn.execute("DELETE FROM ingress_routes WHERE id = ?", (rid,))
            return cur.rowcount > 0
