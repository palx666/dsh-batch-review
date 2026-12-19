#!/usr/bin/env python
"""HTML 回传通道的标准库 unittest（不依赖外网、不需要浏览器）。

覆盖：
    - 无令牌 / 错令牌 → 403；正确令牌 → 200；/health 用 nonce 挑战-应答、
      不接受令牌头（L3），proof = SHA-256(token + nonce)；
    - 服务端按 items 重建 report_text（页面给的 report_text 不被采纳），
      并用 focus 保留“顺序模式跳步警告”（N9）；
    - 结构/跨字段校验：未知字段/type/state、重复 id、超长、blocked_by 悬空、
      assumed_pass 只允许 confirm、block 必须有 blocked_by；
    - Origin/CORS：只回显允许的 Origin（null/file:///本机回环），拒绝其它来源，
      不再发 ACAO:* 与 Private-Network（N13）；
    - 结果文件原子写、不会穿透预置硬链接；write_text 回退用随机名 + os.replace；
    - CSV/XLSX 公式注入中和（含前导空白/控制符绕过，N8）；
    - 令牌路径优先级（REVIEW_TOKEN_FILE > --out > REVIEW_OUT > temp）两端同源（L8）；
    - build 阶段的字段上限校验（L1）、令牌写失败必须让 build 失败（N5）；
    - MAX_BODY 能容纳满字段的合法上限，超限拒绝（L2，函数级，不真发大请求）；
    - HTML 静态契约：探测用 nonce 挑战（不带令牌）、提交仍带令牌、payload 带 focus。

运行：
    python skills/batch-review-table/scripts/test_review_collect.py
"""
import contextlib
import csv
import hashlib
import http.client
import importlib.util
import io
import json
import os
import re
import sys
import tempfile
import threading
import time
import unittest
from http.server import HTTPServer
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

import build_review
import collect_server

TOKEN = "test-token-123"
PAGE = os.path.join(HERE, "..", "assets", "review.html")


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
        "version": collect_server.VERSION,
        "items": [item()],
        "summary": {"pass": 1, "fail": 0, "skip": 0, "block": 0, "open": 0, "assumed": 0},
        "report_text": "PWNED-BY-CLIENT",
    }
    base.update(over)
    return base


def full_item(i):
    """一条占满合法上限的条目（title/answer/note 都到顶）。"""
    return item(id=i, title="t" * collect_server.MAX_TITLE,
                answer="a" * collect_server.MAX_ANSWER,
                note="n" * collect_server.MAX_NOTE,
                assumed_pass=True)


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

    # ---- P3-4 页面 / 收集器版本一致性 ----
    def test_submit_version_mismatch_rejected_without_saving(self):
        wrong = "not-" + collect_server.VERSION
        status, body, _ = self.post(payload(version=wrong))
        self.assertEqual(409, status)
        receipt = json.loads(body)
        self.assertFalse(receipt["ok"])
        self.assertEqual("version mismatch", receipt["error"])
        self.assertEqual(collect_server.VERSION, receipt["expected"])
        self.assertEqual(wrong, receipt["got"])
        self.assertIsNone(self.httpd.latest)
        self.assertIsNone(self.httpd.last_submit)

    def test_submit_without_version_is_rejected(self):
        data = payload()
        data.pop("version")
        status, body, _ = self.post(data)
        self.assertEqual(409, status)
        self.assertEqual("version mismatch", json.loads(body)["error"])
        self.assertIsNone(self.httpd.latest)

    def test_submit_non_string_version_is_rejected(self):
        status, body, _ = self.post(payload(version=int(collect_server.VERSION)))
        self.assertEqual(409, status)
        self.assertEqual("version mismatch", json.loads(body)["error"])
        self.assertIsNone(self.httpd.latest)

    def test_health_reports_the_shared_protocol_version(self):
        status, body, _ = self.request("/health?nonce=abc", method="GET")
        self.assertEqual(200, status)
        self.assertEqual(collect_server.VERSION, json.loads(body)["version"])
        self.assertEqual(build_review.PROTOCOL_VERSION, collect_server.VERSION)

    # ---- /health 挑战-应答（L3） ----
    def test_health_without_nonce_is_400(self):
        status, _, _ = self.request("/health", method="GET")
        self.assertEqual(400, status)
        # 带令牌也不能替代 nonce：挑战参数是协议的一部分。
        status, _, _ = self.request(
            "/health", headers={"X-Review-Token": TOKEN}, method="GET")
        self.assertEqual(400, status)

    def test_health_empty_nonce_is_400(self):
        status, _, _ = self.request("/health?nonce=", method="GET")
        self.assertEqual(400, status)

    def test_health_proof_matches_sha256_token_plus_nonce(self):
        nonce = "0123456789abcdef" * 2
        status, body, _ = self.request("/health?nonce=" + nonce, method="GET")
        self.assertEqual(200, status)
        data = json.loads(body)
        expected = hashlib.sha256((TOKEN + nonce).encode("utf-8")).hexdigest()
        self.assertEqual(expected, data["proof"])
        self.assertEqual(expected, collect_server.health_proof(TOKEN, nonce))
        self.assertTrue(data["ok"])
        self.assertEqual("review-collect", data["service"])
        # 探测是简单 GET，不需要（也不校验）X-Review-Token。
        status2, body2, _ = self.request(
            "/health?nonce=" + nonce,
            headers={"X-Review-Token": "wrong"}, method="GET")
        self.assertEqual(200, status2)
        self.assertEqual(data["proof"], json.loads(body2)["proof"])

    def test_health_proof_does_not_match_another_nonce(self):
        nonce_a, nonce_b = "aa" * 16, "bb" * 16
        _, body_a, _ = self.request("/health?nonce=" + nonce_a, method="GET")
        proof_a = json.loads(body_a)["proof"]
        proof_b = hashlib.sha256((TOKEN + nonce_b).encode("utf-8")).hexdigest()
        self.assertNotEqual(proof_b, proof_a)
        # 没有令牌的端口持有者用错误猜测算同一 nonce 的 proof，也对不上。
        forged = hashlib.sha256(("wrong-token" + nonce_a).encode("utf-8")).hexdigest()
        self.assertNotEqual(forged, proof_a)
        # 服务端无状态：同一 nonce 重复请求返回同一 proof，页面每次探测换新 nonce。
        _, body_a2, _ = self.request("/health?nonce=" + nonce_a, method="GET")
        self.assertEqual(proof_a, json.loads(body_a2)["proof"])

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

    def test_focus_is_kept_and_jump_warning_rebuilt(self):
        data = payload(
            mode="sequential",
            focus=3,
            items=[item(id=1, state="open", answer=""),
                   item(id=2, state="open", answer=""),
                   item(id=3, state="pass", answer="通过")])
        status, _, _ = self.post(data)
        self.assertEqual(200, status)
        saved = self.httpd.latest
        self.assertEqual(3, saved["focus"])
        self.assertIn("跳过了第 1–2 条仍未表态", saved["report_text"])

    def test_jump_warning_range_sorted_for_nonascending_ids(self):
        # P3-B：数组乱序 [3,2,1]、focus=3 时，区间应按 id 输出 1–2，而不是 2–1。
        status, _, _ = self.post(payload(
            mode="sequential",
            focus=3,
            items=[item(id=3, state="pass", answer="通过"),
                   item(id=2, state="open", answer=""),
                   item(id=1, state="open", answer="")]))
        self.assertEqual(200, status)
        self.assertIn("跳过了第 1–2 条仍未表态", self.httpd.latest["report_text"])

    def test_no_jump_warning_without_focus(self):
        data = payload(
            mode="sequential",
            items=[item(id=1, state="open", answer=""),
                   item(id=2, state="pass")])
        status, _, _ = self.post(data)
        self.assertEqual(200, status)
        self.assertNotIn("跳过了第", self.httpd.latest["report_text"])

    def test_no_jump_warning_in_independent_mode(self):
        data = payload(
            mode="independent",
            focus=2,
            items=[item(id=1, state="open", answer=""),
                   item(id=2, state="pass")])
        status, _, _ = self.post(data)
        self.assertEqual(200, status)
        self.assertNotIn("跳过了第", self.httpd.latest["report_text"])

    def test_focus_must_point_to_an_item(self):
        status, _, _ = self.post(payload(items=[item(id=1)], focus=99))
        self.assertEqual(400, status)
        status, _, _ = self.post(payload(items=[item(id=1)], focus="1"))
        self.assertEqual(400, status)
        status, _, _ = self.post(payload(items=[item(id=1)], focus=1.5))
        self.assertEqual(400, status)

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

    def test_too_many_items_rejected(self):
        with self.assertRaises(collect_server.PayloadError):
            collect_server.clean_items([item(id=i) for i in range(1, collect_server.MAX_ITEMS + 2)])

    # ---- 跨字段校验（N9） ----
    def test_blocked_by_must_reference_an_existing_item(self):
        # 引用后面才出现的 id：页面按 id 大小标记阻塞时会这样产生（items 数组
        # 不保证升序），放行。
        status, _, _ = self.post(payload(items=[
            item(id=1, state="block", blocked_by=2), item(id=2)]))
        self.assertEqual(200, status)
        # 悬空 id：拒绝。
        status, _, _ = self.post(payload(items=[
            item(id=1, state="block", blocked_by=99)]))
        self.assertEqual(400, status)
        # 指向自己：拒绝。
        status, _, _ = self.post(payload(items=[
            item(id=1, state="block", blocked_by=1)]))
        self.assertEqual(400, status)
        # 引用前面的真实 id：通过。
        status, _, _ = self.post(payload(items=[
            item(id=1, state="fail", answer="不通过"),
            item(id=2, state="block", blocked_by=1, answer="")]))
        self.assertEqual(200, status)
        self.assertEqual(1, self.httpd.latest["items"][1]["blocked_by"])

    def test_blocked_by_cycle_rejected(self):
        # 互指：报告会写“1 被 #2 阻塞 / 2 被 #1 阻塞”，拒绝（P3-A）。
        status, _, _ = self.post(payload(items=[
            item(id=1, state="block", blocked_by=2),
            item(id=2, state="block", blocked_by=1)]))
        self.assertEqual(400, status)
        # 三节点环：拒绝。
        status, _, _ = self.post(payload(items=[
            item(id=1, state="block", blocked_by=3),
            item(id=2, state="block", blocked_by=1),
            item(id=3, state="block", blocked_by=2)]))
        self.assertEqual(400, status)

    def test_block_without_blocked_by_rejected(self):
        status, _, _ = self.post(payload(items=[item(state="block", blocked_by=None)]))
        self.assertEqual(400, status)

    def test_assumed_pass_only_for_confirm(self):
        status, _, _ = self.post(payload(items=[
            item(id=1, type="text", state="pass", assumed_pass=True)]))
        self.assertEqual(400, status)

    def test_assumed_pass_rejected_for_fail(self):
        status, _, _ = self.post(payload(items=[
            item(id=1, state="fail", answer="不通过", assumed_pass=True)]))
        self.assertEqual(400, status)

    def test_assumed_pass_allowed_for_confirm_pass(self):
        status, _, _ = self.post(payload(items=[item(state="pass", assumed_pass=True)]))
        self.assertEqual(200, status)
        self.assertEqual(1, self.httpd.latest["summary"]["assumed"])

    def test_assumed_pass_allowed_for_confirm_open(self):
        # 审计口径写的是 confirm + open；语义上页面发的是 pass，两种都接受。
        status, _, _ = self.post(payload(items=[
            item(state="open", answer="", assumed_pass=True)]))
        self.assertEqual(200, status)

    # ---- Origin / CORS（N13） ----
    def test_http_origin_is_rejected(self):
        status, _, headers = self.post(payload(), headers={"Origin": "https://evil.example"})
        self.assertEqual(403, status)
        self.assertNotIn("Access-Control-Allow-Origin", headers)

    def test_null_origin_is_allowed_and_echoed(self):
        status, _, headers = self.post(payload(), headers={"Origin": "null"})
        self.assertEqual(200, status)
        self.assertEqual("null", headers.get("Access-Control-Allow-Origin"))
        self.assertNotEqual("*", headers.get("Access-Control-Allow-Origin"))

    def test_no_origin_gets_no_cors_header(self):
        status, _, headers = self.post(payload())
        self.assertEqual(200, status)
        self.assertNotIn("Access-Control-Allow-Origin", headers)

    def test_loopback_origin_is_echoed(self):
        for origin in ("http://127.0.0.1:5555", "http://localhost:1234",
                       "http://[::1]:8777"):
            status, _, headers = self.post(payload(), headers={"Origin": origin})
            self.assertEqual(200, status, origin)
            self.assertEqual(origin, headers.get("Access-Control-Allow-Origin"))

    def test_health_rejects_evil_origin(self):
        status, _, _ = self.request(
            "/health?nonce=abc", headers={"Origin": "https://evil.example"}, method="GET")
        self.assertEqual(403, status)

    def test_health_allowed_origin_gets_cors(self):
        # file:// 页面（Origin: null）要能读到 proof；没有 ACAO 就等同离线。
        status, _, headers = self.request(
            "/health?nonce=abc", headers={"Origin": "null"}, method="GET")
        self.assertEqual(200, status)
        self.assertEqual("null", headers.get("Access-Control-Allow-Origin"))

    def test_options_echoes_allowed_origin_only(self):
        status, _, headers = self.request(
            "/submit", headers={"Origin": "null"}, method="OPTIONS")
        self.assertEqual(204, status)
        self.assertEqual("null", headers.get("Access-Control-Allow-Origin"))
        self.assertIn("X-Review-Token", headers.get("Access-Control-Allow-Headers", ""))
        self.assertNotIn("Access-Control-Allow-Private-Network", headers)

    def test_options_without_origin_has_no_cors(self):
        status, _, headers = self.request("/submit", method="OPTIONS")
        self.assertEqual(204, status)
        self.assertNotIn("Access-Control-Allow-Origin", headers)

    def test_options_from_evil_origin_rejected(self):
        status, _, headers = self.request(
            "/submit", headers={"Origin": "https://evil.example"}, method="OPTIONS")
        self.assertEqual(403, status)
        self.assertNotIn("Access-Control-Allow-Origin", headers)


class BodyLimitTest(unittest.TestCase):
    """L2：MAX_BODY 必须容得下合法上限；函数级断言，不真发 1 MB+ 请求。"""

    def test_200_full_items_pass(self):
        data = payload(items=[full_item(i) for i in range(1, 201)])
        body = json.dumps(data).encode("utf-8")
        self.assertLessEqual(len(body), collect_server.MAX_BODY)
        self.assertTrue(collect_server.valid_body_length(len(body)))
        out = collect_server.build_payload(data)
        self.assertEqual(200, len(out["items"]))

    def test_max_items_full_fields_still_fit(self):
        data = payload(items=[full_item(i) for i in range(1, collect_server.MAX_ITEMS + 1)])
        self.assertLessEqual(len(json.dumps(data)), collect_server.MAX_BODY)

    def test_over_limit_length_rejected(self):
        self.assertTrue(collect_server.valid_body_length(collect_server.MAX_BODY))
        self.assertFalse(collect_server.valid_body_length(collect_server.MAX_BODY + 1))
        self.assertFalse(collect_server.valid_body_length(0))
        self.assertFalse(collect_server.valid_body_length(-1))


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

    def test_out_dir_wins_over_review_out(self):
        # L8：build 侧 --out 优先于 REVIEW_OUT，否则两边解析到不同 sidecar。
        with tempfile.TemporaryDirectory() as d:
            env = {"REVIEW_OUT": os.path.join(d, "other", "result.json")}
            self.assertEqual(
                os.path.join(d, "review-l2-token"),
                build_review.token_file_path(env, out=os.path.join(d, "page.html")))

    def test_explicit_token_file_wins_over_out(self):
        with tempfile.TemporaryDirectory() as d:
            env = {"REVIEW_TOKEN_FILE": os.path.join(d, "explicit-token"),
                   "REVIEW_OUT": os.path.join(d, "result.json")}
            self.assertEqual(
                os.path.join(d, "explicit-token"),
                build_review.token_file_path(env, out=os.path.join(d, "page.html")))

    def test_temp_is_the_last_resort(self):
        self.assertEqual(
            os.path.join(tempfile.gettempdir(), "review-l2-token"),
            build_review.token_file_path({}, out=""))

    def test_build_and_collector_use_the_same_function(self):
        self.assertIs(collect_server.token_file_path, build_review.token_file_path)
        with tempfile.TemporaryDirectory() as d:
            env = {"REVIEW_OUT": os.path.join(d, "result.json")}
            self.assertEqual(
                collect_server.token_file_path(env), build_review.token_file_path(env))

    def test_build_mirrors_to_legacy_temp_unless_explicit(self):
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "review", "page.html")
            with mock.patch.object(build_review.tempfile, "gettempdir", return_value=d):
                self.assertEqual(
                    [os.path.join(d, "review", "review-l2-token"),
                     os.path.join(d, "review-l2-token")],
                    build_review.token_file_paths({}, out=out))
            explicit = {"REVIEW_TOKEN_FILE": os.path.join(d, "tok")}
            self.assertEqual(
                [os.path.join(d, "tok")],
                build_review.token_file_paths(explicit, out=out))

    def test_collector_falls_back_to_legacy_temp(self):
        # 旧版默认路径（<temp>/review-l2-token）只作兼容兜底：REVIEW_OUT 目录没有
        # 令牌时仍能找到 build 镜像的同一份，避免裸启动直接 403 丢答案。
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "review-l2-token"), "w", encoding="utf-8") as f:
                f.write("legacy-token\n")
            env = {"REVIEW_OUT": os.path.join(d, "archive", "result.json")}
            with mock.patch.object(build_review.tempfile, "gettempdir", return_value=d):
                self.assertEqual("legacy-token", collect_server.resolve_token(env))

    def test_explicit_missing_token_file_does_not_fall_back(self):
        with tempfile.TemporaryDirectory() as d:
            with open(os.path.join(d, "review-l2-token"), "w", encoding="utf-8") as f:
                f.write("legacy-token\n")
            env = {"REVIEW_TOKEN_FILE": os.path.join(d, "missing")}
            with mock.patch.object(build_review.tempfile, "gettempdir", return_value=d):
                self.assertIsNone(collect_server.resolve_token(env))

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


class BuildValidationTest(unittest.TestCase):
    def assert_rejects(self, data, needle):
        with self.assertRaises(SystemExit) as cm:
            build_review.validate_items(data)
        self.assertIn(needle, str(cm.exception.code))

    def test_accepts_valid_items(self):
        build_review.validate_items({"title": "ok", "items": [
            {"id": 1, "type": "confirm"},
            {"id": 2, "type": "choice"},
            {"id": 3, "type": "bool"},
            {"id": 4, "type": "scale"},
            {"id": 5, "type": "text"},
        ]})

    def test_bool_id_rejected(self):
        self.assert_rejects({"items": [{"id": True}]}, "id 必须是整数")

    def test_duplicate_ids_rejected(self):
        self.assert_rejects(
            {"items": [{"id": 1}, {"id": 1}]}, "items[2] 的 id 与前面的条目重复")

    def test_unknown_type_rejected(self):
        self.assert_rejects(
            {"items": [{"id": 1, "type": "confirm"}, {"id": 2, "type": "radio"}]},
            "items[2] 的 type 不受支持")

    def test_too_many_items_rejected(self):
        self.assert_rejects(
            {"items": [{"id": i} for i in range(1, build_review.MAX_ITEMS + 2)]},
            "items 过多")

    def test_overlong_title_rejected(self):
        self.assert_rejects(
            {"items": [{"id": 1}, {"id": 2, "label": "x" * (build_review.MAX_TITLE + 1)}]},
            "items[2] 的标题超长")

    def test_overlong_op_title_rejected(self):
        self.assert_rejects(
            {"items": [{"id": 1, "op": "x" * (build_review.MAX_TITLE + 1)}]},
            "items[1] 的标题超长")

    def test_overlong_data_title_rejected(self):
        self.assert_rejects(
            {"title": "x" * (build_review.MAX_TITLE + 1), "items": [{"id": 1}]},
            "title 超长")

    def test_overlong_answer_and_note_rejected(self):
        self.assert_rejects(
            {"items": [{"id": 1, "answer": "x" * (build_review.MAX_ANSWER + 1)}]},
            "items[1] 的 answer 超长")
        self.assert_rejects(
            {"items": [{"id": 1, "note": "x" * (build_review.MAX_NOTE + 1)}]},
            "items[1] 的 note 超长")

    def test_shared_constants_match_collector(self):
        self.assertEqual(build_review.MAX_ITEMS, collect_server.MAX_ITEMS)
        self.assertEqual(build_review.MAX_TITLE, collect_server.MAX_TITLE)
        self.assertEqual(build_review.MAX_SLUG, collect_server.MAX_SLUG)
        self.assertEqual(build_review.MAX_ANSWER, collect_server.MAX_ANSWER)
        self.assertEqual(build_review.MAX_NOTE, collect_server.MAX_NOTE)
        self.assertEqual(build_review.MAX_GENERATED, collect_server.MAX_GENERATED)
        self.assertEqual(build_review.ITEM_TYPES, collect_server.ITEM_TYPES)


class BuildWriteTest(unittest.TestCase):
    def test_write_text_replaces_hardlink_without_writing_through(self):
        with tempfile.TemporaryDirectory() as d:
            victim = os.path.join(d, "victim.txt")
            with open(victim, "w", encoding="utf-8") as f:
                f.write("SENTINEL")
            target = os.path.join(d, "review.html")
            try:
                os.link(victim, target)
            except (OSError, NotImplementedError):
                self.skipTest("hardlink 不可用")
            final = build_review.write_text("NEW BODY", target, "slug", "html")
            self.assertEqual(os.path.abspath(target), final)
            with open(victim, encoding="utf-8") as f:
                self.assertEqual("SENTINEL", f.read())
            with open(target, encoding="utf-8") as f:
                self.assertEqual("NEW BODY", f.read())

    def test_write_text_fallback_uses_random_name(self):
        final = None
        with tempfile.TemporaryDirectory() as d:
            blocker = os.path.join(d, "a-directory")
            os.makedirs(blocker)
            with mock.patch.object(build_review.tempfile, "gettempdir", return_value=d), \
                 contextlib.redirect_stderr(io.StringIO()):
                final = build_review.write_text("FALLBACK", blocker, "slug", "html")
            try:
                self.assertEqual(d, os.path.dirname(final))
                base = os.path.basename(final)
                self.assertTrue(base.startswith("review-slug-"), base)
                self.assertTrue(base.endswith(".html"), base)
                with open(final, encoding="utf-8") as f:
                    self.assertEqual("FALLBACK", f.read())
                # 不再用固定的 review-<slug>.<ext>。
                self.assertFalse(os.path.exists(os.path.join(d, "review-slug.html")))
            finally:
                if final and os.path.exists(final):
                    os.unlink(final)


class BuildFormulaTest(unittest.TestCase):
    def test_formula_like_strips_leading_whitespace(self):
        for value in (" =1+1", "\t@x", "\r\n-2", "\x00+3"):
            self.assertTrue(build_review.formula_like(value), repr(value))
        self.assertFalse(build_review.formula_like(" 正常标题"))
        self.assertFalse(build_review.formula_like(""))

    def test_safe_cell_keeps_leading_whitespace(self):
        self.assertEqual("' =1+1", build_review.safe_cell(" =1+1"))
        self.assertEqual("'\t@x", build_review.safe_cell("\t@x"))
        # 前导 CR/LF 会造出跨行单元格，回退到剥空白（P3-D）。
        self.assertEqual("'-2", build_review.safe_cell("\r\n-2"))
        self.assertEqual("'=1+1", build_review.safe_cell("\r\n=1+1"))
        self.assertEqual("正常", build_review.safe_cell("正常"))

    def test_csv_neutralises_formula_prefixes(self):
        data = {"items": [
            {"id": 1, "label": "=cmd|' /C calc'!A0"},
            {"id": 2, "label": "+1+1"},
            {"id": 3, "label": "-2+3"},
            {"id": 4, "label": "@SUM(A1:A2)"},
            {"id": 5, "label": "  =HYPERLINK(\"http://x\")"},
            {"id": 6, "label": "正常标题"},
        ]}
        rows = list(csv.reader(io.StringIO(build_review.render_csv(data))))
        self.assertEqual(
            ["'=cmd|' /C calc'!A0", "'+1+1", "'-2+3", "'@SUM(A1:A2)",
             "'  =HYPERLINK(\"http://x\")", "正常标题"],
            [row[2] for row in rows[1:]])

    def test_csv_neutralises_formula_in_expect_column(self):
        data = {"items": [{"id": 1, "label": "ok", "expect": " =HYPERLINK(\"http://x\")"}]}
        rows = list(csv.reader(io.StringIO(build_review.render_csv(data))))
        self.assertTrue(rows[1][3].startswith("' ="), rows[1][3])

    @unittest.skipUnless(importlib.util.find_spec("openpyxl"), "openpyxl 未安装")
    def test_xlsx_forces_text_for_formula_like_cells(self):
        from openpyxl import load_workbook

        data = {"items": [
            {"id": 1, "label": "=1+1", "expect": "@x"},
            {"id": 2, "label": " =1+1", "expect": "\t-2"},
            {"id": 3, "label": "正常标题"},
        ]}
        with tempfile.TemporaryDirectory() as d:
            out = os.path.join(d, "review.xlsx")
            build_review.render_xlsx(data, out)
            ws = load_workbook(out).active
            self.assertEqual("=1+1", ws["C2"].value)
            self.assertEqual("s", ws["C2"].data_type)
            self.assertEqual("s", ws["C3"].data_type)
            self.assertEqual(" =1+1", ws["C3"].value)
            self.assertEqual("s", ws["D3"].data_type)


class BuildTokenSidecarTest(unittest.TestCase):
    """N5：令牌 sidecar 写不进去时 build 必须失败，且不能留下页面。"""

    def _run_main(self, out_dir):
        data_path = os.path.join(out_dir, "items.json")
        with open(data_path, "w", encoding="utf-8") as f:
            json.dump({"id": "slug", "title": "t", "items": [{"id": 1, "type": "confirm"}]}, f)
        out = os.path.join(out_dir, "review.html")
        argv = ["build_review.py", "--data", data_path, "--out", out]
        return out, argv

    def test_token_write_failure_fails_build(self):
        with tempfile.TemporaryDirectory() as d:
            out, argv = self._run_main(d)
            stderr = io.StringIO()
            env = {"REVIEW_TOKEN_FILE": os.path.join(d, "tok")}
            with mock.patch.dict(os.environ, env), \
                 mock.patch.object(build_review, "write_token_file",
                                   side_effect=OSError("denied")), \
                 mock.patch.object(sys, "argv", argv), \
                 mock.patch("sys.stderr", stderr), \
                 mock.patch("sys.stdout", io.StringIO()):
                with self.assertRaises(SystemExit) as cm:
                    build_review.main()
            self.assertEqual(1, cm.exception.code)
            self.assertIn("回传令牌文件写入失败", stderr.getvalue())
            self.assertIn(os.path.join(d, "tok"), stderr.getvalue())
            self.assertFalse(os.path.exists(out))

    def test_token_write_does_not_write_through_hardlink(self):
        with tempfile.TemporaryDirectory() as d:
            victim = os.path.join(d, "victim.txt")
            with open(victim, "w", encoding="utf-8") as f:
                f.write("SENTINEL")
            target = os.path.join(d, "review-l2-token")
            try:
                os.link(victim, target)
            except (OSError, NotImplementedError):
                self.skipTest("hardlink 不可用")
            build_review.write_token_file(target, "new-token")
            with open(victim, encoding="utf-8") as f:
                self.assertEqual("SENTINEL", f.read())
            with open(target, encoding="utf-8") as f:
                self.assertEqual("new-token", f.read().strip())

    def test_token_written_next_to_out_and_embedded_in_page(self):
        with tempfile.TemporaryDirectory() as d:
            out, argv = self._run_main(d)
            legacy_dir = os.path.join(d, "tmp")
            os.makedirs(legacy_dir)
            stdout = io.StringIO()
            with mock.patch.dict(os.environ, {"REVIEW_TOKEN_FILE": "", "REVIEW_OUT": ""}), \
                 mock.patch.object(build_review.tempfile, "gettempdir",
                                   return_value=legacy_dir), \
                 mock.patch.object(sys, "argv", argv), \
                 mock.patch("sys.stdout", stdout):
                build_review.main()
            tok_path = os.path.join(d, "review-l2-token")
            mirror = os.path.join(legacy_dir, "review-l2-token")
            self.assertTrue(os.path.exists(tok_path), tok_path)
            self.assertTrue(os.path.exists(mirror), mirror)
            self.assertTrue(os.path.exists(out))
            with open(tok_path, encoding="utf-8") as f:
                token = f.read().strip()
            with open(mirror, encoding="utf-8") as f:
                self.assertEqual(token, f.read().strip())
            with open(out, encoding="utf-8") as f:
                html = f.read()
            match = re.search(r'const REVIEW_TOKEN = "([^"]+)";', html)
            self.assertIsNotNone(match)
            self.assertEqual(token, match.group(1))
            self.assertIn("TOKEN_FILE:", stdout.getvalue())
            self.assertIn(tok_path, stdout.getvalue())


class ReviewPageContractTest(unittest.TestCase):
    """HTML 无法在 Python 里跑，至少守住几条会破坏回传/校验的静态契约。"""

    @classmethod
    def setUpClass(cls):
        with open(PAGE, encoding="utf-8") as f:
            cls.html = f.read()

    def _block(self, start, end):
        begin = self.html.index(start)
        finish = self.html.index(end, begin)
        return self.html[begin:finish]

    def test_probe_channel_uses_challenge_not_token(self):
        probe = self._block("async function probeChannel(", "function scheduleReconnect(")
        self.assertIn("nonce", probe)
        self.assertIn("proof", probe)
        self.assertNotIn("X-Review-Token", probe)
        # 挑战请求在 verifyPort：只带 nonce，不带令牌。
        verify = self._block("async function verifyPort(", "async function probeChannel(")
        self.assertIn("/health?nonce=", verify)
        self.assertIn("proof", verify)
        self.assertNotIn("X-Review-Token", verify)
        # 挑战计算本身用 WebCrypto（在这段函数之前定义）。
        wide = self._block("function randomNonce(){", "function scheduleReconnect(")
        self.assertIn("crypto.subtle", wide)

    def test_submit_reverifies_and_never_blinds(self):
        submit = self._block("async function submitReport(", "/* ---------- events")
        self.assertIn("verifyPort(chanPort, randomNonce())", submit)
        self.assertIn("校验失败", submit)
        self.assertIn("未找到可验证的回传通道", submit)
        self.assertIn('"X-Review-Token": REVIEW_TOKEN', submit)
        # 不再按端口顺序盲试：submit 里不出现端口列表，也没有“盲试”文案。
        self.assertNotIn("SUBMIT_PORTS", submit)
        self.assertNotIn("盲试", self.html)

    def test_status_names_unverified_and_unsupported(self):
        self.assertIn("回传通道：未验证", self.html)
        self.assertIn("浏览器不支持校验", self.html)

    def test_report_payload_carries_focus(self):
        block = self._block("function reportPayload(){", "/* ---------- output")
        self.assertIn("focus:", block)

    def test_page_carries_and_sends_the_protocol_version(self):
        self.assertIn("const REVIEW_VERSION = /*__REVIEW_VERSION__*/;", self.html)
        payload = self._block("function reportPayload(){", "/* ---------- output")
        self.assertIn("version: REVIEW_VERSION", payload)

    def test_probe_rejects_a_different_protocol_version(self):
        verify = self._block("async function verifyPort(", "async function probeChannel(")
        self.assertIn("receipt.version", verify)
        self.assertIn("REVIEW_VERSION", verify)
        self.assertIn("chanVersionMismatch", verify)
        probe = self._block("async function probeChannel(", "function scheduleReconnect(")
        self.assertIn("chanVersionMismatch = null", probe)
        boot = self._block("probeChannel().then(function(p){", '$("btnCopy").addEventListener')
        self.assertIn("chanVersionMismatch", boot)

    def test_submit_mismatch_names_versions_and_falls_back_to_copy(self):
        self.assertIn("版本不匹配", self.html)
        submit = self._block("async function submitReport(", "/* ---------- events")
        self.assertIn("receipt.version !== REVIEW_VERSION", submit)
        self.assertIn('receipt.error === "version mismatch"', submit)
        self.assertIn("版本不匹配", submit)
        self.assertIn("showCopyPanel(buildReport())", submit)


class ProtocolVersionTest(unittest.TestCase):
    """A19 / P3-4：页面嵌入收集器的协议版本，build 只从一处取版本。"""

    def test_collector_uses_the_shared_protocol_version(self):
        self.assertEqual(build_review.PROTOCOL_VERSION, collect_server.VERSION)

    def test_render_html_embeds_the_protocol_version(self):
        html = build_review.render_html(
            {"id": "x", "items": [{"id": 1, "type": "confirm"}]}, "T")
        self.assertIn('const REVIEW_VERSION = "%s";' % collect_server.VERSION, html)


class TemplatePlaceholderTest(unittest.TestCase):
    """审查者提供的文字不能再次触发模板占位符替换。"""

    def test_reviewer_text_cannot_trigger_placeholder_substitution(self):
        data = {
            "id": "x",
            "items": [{
                "id": 1,
                "type": "text",
                "label": "literal /*__REVIEW_TOKEN__*/ and /*__REVIEW_PATH__*/ text",
                "answer": "also /*__REVIEW_DATA__*/",
            }],
        }
        html = build_review.render_html(data, "S3CRET-TOKEN", path="C:/out/review.html")
        self.assertEqual(1, html.count("S3CRET-TOKEN"), "the token is substituted only at its own placeholder")
        self.assertIn("literal /*__REVIEW_TOKEN__*/ and /*__REVIEW_PATH__*/ text", html)
        self.assertIn("also /*__REVIEW_DATA__*/", html)
        expected_path = ("const FILE_PATH = "
                         + build_review.js_json(os.path.abspath("C:/out/review.html")) + ";")
        self.assertIn(expected_path, html)
        self.assertNotIn("/*__REVIEW_DATA__*/", html.replace("also /*__REVIEW_DATA__*/", ""))


if __name__ == "__main__":
    unittest.main(verbosity=2)
