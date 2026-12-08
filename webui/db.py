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
                """
            )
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
            rows = conn.execute(sql, params).fetchall()
            records = []
            for r in rows:
                item = dict(r)
                item["active"] = bool(item["active"])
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

    def create_region_group(self, name, strategy="url-test", filter_regex="", providers=None, tolerance=50, interval_sec=300, enabled=True, priority=100):
        now = self._now()
        with self._connect() as conn:
            cur = conn.execute(
                """
                INSERT INTO region_groups
                (name, strategy, filter_regex, providers_json, tolerance, interval_sec, enabled, priority, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        }
        for k, col in mapping.items():
            if k in fields:
                v = fields[k]
                if k == "enabled":
                    v = 1 if v else 0
                elif k in ("tolerance", "interval_sec", "priority"):
                    v = int(v)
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
