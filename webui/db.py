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
