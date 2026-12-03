#!/usr/bin/env python
"""HTML 回传通道的标准库 unittest（不依赖外网、不需要浏览器）。

覆盖：
    - 无令牌 / 错令牌 → 403；正确令牌 → 200；
    - 服务端按 items 重建 report_text（页面给的 report_text 不被采纳）；
    - 结构校验拒绝（items 非数组、未知字段、未知 state、超长标题、非法 mode）；
    - Origin 为任意 http(s) 站点 → 403（file:// 的 null 仍放行）；
    - 结果文件原子写，不会穿透预置硬链接；
    - CSV 公式注入中和；XLSX 显式文本（openpyxl 可用时）；
    - 令牌解析：REVIEW_TOKEN / REVIEW_TOKEN_FILE / 默认路径。

运行：
    python skills/batch-review-table/scripts/test_review_collect.py
"""
import csv
import http.client
import importlib.util
import io
import json
import os
import sys
import tempfile
import threading
import unittest
from http.server import HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import build_review
import collect_server

TOKEN = "test-token-123"


def item(**over):
    base = {
        "id": 1, "type": "confirm", "title": "第一条", "state": "pass",
        "answer": "通过", "blocked_by": None, "assumed_pass": False, "note": "",
    }
    base.update(over)
    return base


def payload(**over):
    base = {
        "title": "测试批阅",
        "id": "t",
        "mode": "independent",
        "generated_at": "2026-01-01T00:00:00.000Z",
        "items": [item()],
        "summary": {"pass": 1, "fail": 0, "skip": 0, "block": 0, "open": 0, "assumed": 0},
        "report_text": "PWNED-BY-CLIENT",
    }
    base.update(over)
    return base


class CollectorServerTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.httpd = HTTPServer(("127.0.0.1", 0), collect_server.Handler)
        cls.httpd.token = TOKEN
        cls.httpd.timeout = 0.2
        cls.httpd.latest = None
        cls.httpd.last_submit = None
        cls.port = cls.httpd.server_address[1]
        cls._stop = False
        cls.thread = threading.Thread(target=cls._loop, daemon=True)
        cls.thread.start()

    @classmethod
    def _loop(cls):
        while not cls._stop:
            cls.httpd.handle_request()

    @classmethod
    def tearDownClass(cls):
        cls._stop = True
        cls.thread.join(5)
        cls.httpd.server_close()

    def setUp(self):
        self.httpd.latest = None
        self.httpd.last_submit = None

    def request(self, path, body=None, headers=None, method="POST"):
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            conn.request(method, path, body=body, headers=headers or {})
            resp = conn.getresponse()
            return resp.status, resp.read(), dict(resp.getheaders())
        finally:
            conn.close()

    def post(self, data, token=TOKEN, headers=None):
        h = {"Content-Type": "application/json"}
        if token is not None:
            h["X-Review-Token"] = token
        if headers:
            h.update(headers)
        return self.request("/submit", body=json.dumps(data).encode("utf-8"), headers=h)

    # ---- 令牌 ----
    def test_missing_token_gets_403(self):
        status, _, _ = self.post(payload(), token=None)
        self.assertEqual(403, status)
        self.assertIsNone(self.httpd.latest)

    def test_wrong_token_gets_403(self):
        status, _, _ = self.post(payload(), token="not-the-token")
        self.assertEqual(403, status)
        self.assertIsNone(self.httpd.latest)

    def test_correct_token_gets_200(self):
        status, body, _ = self.post(payload())
        self.assertEqual(200, status)
        self.assertEqual(1, json.loads(body)["received"])
        self.assertIsNotNone(self.httpd.latest)

    # ---- 服务端重建 ----
    def test_report_text_is_rebuilt_not_trusted(self):
        data = payload(items=[item(assumed_pass=True)])
        status, body, _ = self.post(data)
        self.assertEqual(200, status)
        saved = self.httpd.latest
        self.assertNotIn("PWNED-BY-CLIENT", saved["report_text"])
        self.assertIn("【批阅】测试批阅", saved["report_text"])
        # 页面可能少给“未实测”，服务端按 assumed_pass 补上，避免 agent 误读。
        self.assertIn("通过（未实测）", saved["report_text"])
        self.assertEqual(1, saved["summary"]["assumed"])
        self.assertEqual(
            sorted(collect_server.ITEM_FIELDS), sorted(saved["items"][0].keys()))

    # ---- 结构校验 ----
    def test_items_must_be_a_list(self):
        status, _, _ = self.post(payload(items="nope"))
        self.assertEqual(400, status)

    def test_unknown_state_rejected(self):
        status, _, _ = self.post(payload(items=[item(state="maybe")]))
        self.assertEqual(400, status)

    def test_overlong_title_rejected(self):
        status, _, _ = self.post(payload(items=[item(title="x" * 400)]))
        self.assertEqual(400, status)

    def test_unknown_item_field_rejected(self):
        # 白名单是拒绝制，不是静默丢弃：未知字段整单 400。
        status, _, _ = self.post(payload(items=[item(foo="bar")]))
        self.assertEqual(400, status)

    def test_bad_mode_rejected(self):
        status, _, _ = self.post(payload(mode="weird"))
        self.assertEqual(400, status)

    def test_duplicate_item_ids_rejected(self):
        status, _, _ = self.post(payload(items=[item(id=1), item(id=1)]))
        self.assertEqual(400, status)

    # ---- Origin ----
    def test_http_origin_is_rejected(self):
        status, _, _ = self.post(payload(), headers={"Origin": "https://evil.example"})
        self.assertEqual(403, status)

    def test_null_origin_is_allowed_with_token(self):
        status, _, _ = self.post(payload(), headers={"Origin": "null"})
        self.assertEqual(200, status)

    # ---- 协议面 ----
    def test_health_needs_no_token(self):
        status, body, _ = self.request("/health", method="GET")
        self.assertEqual(200, status)
        self.assertTrue(json.loads(body)["ok"])

    def test_options_advertises_token_header(self):
        status, _, headers = self.request("/submit", method="OPTIONS")
        self.assertEqual(204, status)
        allowed = headers.get("Access-Control-Allow-Headers", "")
        self.assertIn("X-Review-Token", allowed)
        self.assertIn("Access-Control-Allow-Private-Network", headers)


class SlowBodyTest(unittest.TestCase):
    """带令牌但 body 只发一半：socket 读超时必须有界（单线程也不会被永久卡住）。"""

    def setUp(self):
        class ShortTimeoutHandler(collect_server.Handler):
            timeout = 0.3

        self.httpd = HTTPServer(("127.0.0.1", 0), ShortTimeoutHandler)
        self.httpd.token = TOKEN
        self.httpd.timeout = 0.1
        self.httpd.latest = None
        self.httpd.last_submit = None
        self.port = self.httpd.server_address[1]
        self._stop = False
        self.thread = threading.Thread(target=self._loop, daemon=True)
        self.thread.start()

    def _loop(self):
        while not self._stop:
            self.httpd.handle_request()

    def tearDown(self):
        self._stop = True
        self.thread.join(5)
        self.httpd.server_close()

    def test_half_body_times_out_with_408(self):
        import socket
        import time

        sock = socket.create_connection(("127.0.0.1", self.port), timeout=5)
        try:
            head = ("POST /submit HTTP/1.1\r\nHost: 127.0.0.1\r\n"
                    "Content-Type: application/json\r\n"
                    "X-Review-Token: %s\r\nContent-Length: 100\r\n\r\n{" % TOKEN)
            sock.sendall(head.encode("ascii"))
            started = time.time()
            data = sock.recv(4096)
            elapsed = time.time() - started
        finally:
            sock.close()
        self.assertIn(b"408", data.split(b"\r\n")[0])
        self.assertGreaterEqual(elapsed, 0.2)
        self.assertLess(elapsed, 5)
        self.assertIsNone(self.httpd.latest)


class TokenResolutionTest(unittest.TestCase):
    def test_env_token_wins(self):
        self.assertEqual(
            "abc", collect_server.resolve_token({"REVIEW_TOKEN": "abc"}, "/no/such/file"))

    def test_token_file_is_read(self):
        with tempfile.TemporaryDirectory() as d:
            p = os.path.join(d, "review-l2-token")
            with open(p, "w", encoding="utf-8") as f:
                f.write("file-token\n")
            self.assertEqual("file-token", collect_server.resolve_token({}, p))

    def test_missing_token_returns_none(self):
        with tempfile.TemporaryDirectory() as d:
            self.assertIsNone(collect_server.resolve_token({}, os.path.join(d, "absent")))

    def test_default_token_file_follows_review_out(self):
        with tempfile.TemporaryDirectory() as d:
            env = {"REVIEW_OUT": os.path.join(d, "result.json")}
            self.assertEqual(
                os.path.join(d, "review-l2-token"),
                collect_server.token_file_path(env))

    def test_build_writes_the_same_path(self):
        with tempfile.TemporaryDirectory() as d:
            env = {"REVIEW_OUT": os.path.join(d, "result.json")}
            self.assertEqual(
                collect_server.token_file_path(env), build_review.token_file_path(env))

    def test_build_token_file_roundtrip(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, "review-l2-token")
            build_review.write_token_file(path, "round-trip-token")
            self.assertEqual("round-trip-token", collect_server.resolve_token({}, path))


class AtomicResultTest(unittest.TestCase):
    def test_save_result_does_not_write_through_hardlink(self):
        with tempfile.TemporaryDirectory() as d:
            target = os.path.join(d, "review-l2-result.json")
            with open(target, "w", encoding="utf-8") as f:
                f.write("SENTINEL")
            linked = os.path.join(d, "pre-planted.json")
            try:
                os.link(target, linked)
            except (OSError, NotImplementedError):
                self.skipTest("hardlink 不可用")
            collect_server.save_result(target, {"ok": True, "report_text": "new"})
            with open(linked, encoding="utf-8") as f:
                self.assertEqual("SENTINEL", f.read())
            with open(target, encoding="utf-8") as f:
                self.assertEqual("new", json.load(f)["report_text"])


class BuildReviewTest(unittest.TestCase):
    def test_html_embeds_token(self):
        html = build_review.render_html({"items": []}, "TOKEN-XYZ")
        self.assertIn('const REVIEW_TOKEN = "TOKEN-XYZ";', html)
        self.assertNotIn("/*__REVIEW_TOKEN__*/", html)

    def test_html_embeds_data(self):
        html = build_review.render_html({"id": "x", "items": [{"id": 1, "type": "text"}]})
        self.assertIn('"id": "x"', html)
        self.assertNotIn("/*__REVIEW_DATA__*/", html)

    def test_csv_neutralises_formula_prefixes(self):
        data = {"items": [
            {"id": 1, "label": "=cmd|' /C calc'!A0"},
            {"id": 2, "label": "+1+1"},
            {"id": 3, "label": "-2+3"},
            {"id": 4, "label": "@SUM(A1:A2)"},
            {"id": 5, "label": "正常标题"},
        ]}
        rows = list(csv.reader(io.StringIO(build_review.render_csv(data))))
        self.assertEqual(
            ["'=cmd|' /C calc'!A0", "'+1+1", "'-2+3", "'@SUM(A1:A2)", "正常标题"],
            [row[2] for row in rows[1:]])

    def test_csv_neutralises_formula_in_expect_column(self):
        data = {"items": [{"id": 1, "label": "ok", "expect": "=HYPERLINK(\"http://x\")"}]}
        rows = list(csv.reader(io.StringIO(build_review.render_csv(data))))
        self.assertTrue(rows[1][3].startswith("'="))

    @unittest.skipUnless(importlib.util.find_spec("openpyxl"), "openpyxl 未安装")
    def test_xlsx_forces_text_for_formula_like_cells(self):
        from openpyxl import load_workbook

        data = {"items": [
            {"id": 1, "label": "=1+1", "expect": "@x"},
            {"id": 2, "label": "正常标题"},
        ]}
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "review.xlsx")
            build_review.render_xlsx(data, out)
            ws = load_workbook(out).active
            self.assertEqual("=1+1", ws["C2"].value)
            self.assertEqual("s", ws["C2"].data_type)
            self.assertEqual("s", ws["C3"].data_type)
            self.assertEqual("s", ws["D2"].data_type)


if __name__ == "__main__":
    unittest.main(verbosity=2)
