#!/usr/bin/env python
"""
L2 回传服务：页面点“提交”→ POST JSON → 回执 + 结果落盘 + stdout → 退出。

安全模型（P1-6 / N13 / L3）
    build_review.py 生成页面时生成随机令牌，写进页面（const REVIEW_TOKEN）并写
    sidecar 文件；本服务启动时必须拿到同一令牌，POST /submit 必须带
    X-Review-Token 头（hmac.compare_digest 比对），不匹配或缺失一律 403。
    端口探测用挑战-应答，探测请求里不放令牌：页面生成随机 nonce，请求
    /health?nonce=<hex>，服务端回 proof = SHA-256(token + nonce)；抢占端口的进程
    看得到 nonce 但拿不到 token，算不出匹配的 proof，页面就不会把它当成在线通道。
    CORS 只对允许的 Origin 回显（file:// 的 null、无 Origin、本机回环来源），
    其它来源 403；不再发送 Access-Control-Allow-Private-Network。
    注意：Origin 过滤不是安全边界（本机进程可以伪造）；令牌 + proof 才是。
    同用户仍可读 sidecar / 页面源码拿到令牌——见 references/html-fallback.md。

协议
    GET  /health?nonce=<hex>
                   → 200 {"ok":true,"service":"review-collect","version":"2",
                          "proof":"<sha256(token+nonce) 的十六进制>"}
                     不需要令牌头；缺/空 nonce → 400
    POST /submit   → 200 {"ok":true,"received":<条目数>,"version":"2"}
                     body 必须含 items[] 且 version == VERSION，头必须带 X-Review-Token
                     版本不同或缺失 → 409 {"ok":false,"error":"version mismatch","expected":"2","got":...}
    OPTIONS *      → 204 + CORS 头（只回显允许的 Origin）

行为
    - 端口从 REVIEW_PORTS 里按顺序挑第一个能绑的（默认 8777–8780），页面用同一组端口探测；
    - 收到第一次提交后再等 REVIEW_GRACE 秒（默认 10）：期间可改答案重提，只保留最后一次；
    - 服务端不信任页面给的 report_text / summary：按 items 字段白名单重建后写盘；
    - 结果用临时文件 + os.replace 原子写入 <TEMP>/review-l2-result.json，并打到 stdout；
    - 单线程同步处理，每个连接有 socket 读超时（REVIEW_READ_TIMEOUT，默认 10 秒），
      半截 POST 不会把 /health 或整个进程无限期卡住。

环境变量
    REVIEW_TOKEN        直接给出令牌（优先；适合测试或手动跑）
    REVIEW_TOKEN_FILE   令牌文件路径；优先级见 build_review.token_file_path()
                        （REVIEW_TOKEN_FILE > --out 目录 > REVIEW_OUT 目录 > 临时目录）
    REVIEW_PORTS        默认 8777,8778,8779,8780
    REVIEW_OUT          存档路径，默认 <temp>/review-l2-result.json
    REVIEW_TIMEOUT      总共等多久，默认 900 秒
    REVIEW_GRACE        首次提交后再等多久收尾，默认 10 秒
    REVIEW_READ_TIMEOUT 单次请求 body 读取超时，默认 10 秒
"""
import hashlib
import hmac
import json
import os
import re
import socket
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, HTTPServer
from urllib.parse import parse_qs, urlsplit

import build_review  # 同目录：字段上限与令牌路径的唯一来源（避免两端口径漂移）

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

VERSION = build_review.PROTOCOL_VERSION
PORTS = [int(p) for p in os.environ.get("REVIEW_PORTS", "8777,8778,8779,8780").split(",") if p.strip()]
OUT = os.environ.get("REVIEW_OUT") or os.path.join(tempfile.gettempdir(), "review-l2-result.json")
TIMEOUT = int(os.environ.get("REVIEW_TIMEOUT", "900"))
GRACE = int(os.environ.get("REVIEW_GRACE", "10"))
READ_TIMEOUT = float(os.environ.get("REVIEW_READ_TIMEOUT", "10"))
# 合法上限：1000 条 × (title 300 + answer 4000 + note 4000) = 8.3M 字符；
# UTF-8 中文 3 B/字符 ≈ 24.9 MB，4 B/字符（emoji）≈ 33.2 MB，再加 JSON 结构开销取 40 MB。
# 原来的 1 MB 连 200 条满字段都装不下，会出现“页面能填、服务端 413”的自相矛盾（L2）。
MAX_BODY = 40_000_000


def valid_body_length(n):
    """Content-Length 准入判断；单独成函数，测超限时不用真发 1 MB+ 请求。"""
    return 0 < n <= MAX_BODY


def health_proof(token, nonce):
    """挑战-应答：proof = SHA-256(token + nonce) 的十六进制（L3）。

    页面本地也算一遍并比对；探测请求不带令牌，端口持有者拿不到 token 就伪造不了。
    """
    if isinstance(token, bytes):
        token = token.decode("utf-8", "replace")
    return hashlib.sha256((str(token) + str(nonce)).encode("utf-8")).hexdigest()


# 提交内容的白名单与长度上限：超限/未知字段一律拒绝，不做“尽力保留”。
# 常量与 build_review.py 同源（build 阶段就先拦一次，避免“页面能填、提交 400”）。
MAX_ITEMS = build_review.MAX_ITEMS
MAX_TITLE = build_review.MAX_TITLE
MAX_SLUG = build_review.MAX_SLUG
MAX_ANSWER = build_review.MAX_ANSWER
MAX_NOTE = build_review.MAX_NOTE
MAX_GENERATED = build_review.MAX_GENERATED
ITEM_TYPES = build_review.ITEM_TYPES
ITEM_STATES = {"pass": "✅", "fail": "❌", "skip": "⏭", "block": "⛔", "open": "·"}
ITEM_FIELDS = {"id", "type", "title", "state", "answer", "blocked_by", "assumed_pass", "note"}


class PayloadError(ValueError):
    """提交结构不合法；消息会回给页面，也是测试的断言点。"""


# 与 build_review.token_file_path 是同一个函数（审计 L8：两端唯一口径）。
# 优先级：REVIEW_TOKEN_FILE > build 的 --out 目录 > REVIEW_OUT 目录 > 系统临时目录；
# collector 没有 --out，所以启动时用 REVIEW_TOKEN_FILE=<build 打印的 TOKEN_FILE>，
# 或让 REVIEW_OUT 与页面同目录，才能和 build 写到同一个文件。
token_file_path = build_review.token_file_path


def token_read_paths(env=None, path=None):
    """读令牌的候选路径：显式 path > 规范位置 > 旧版默认位置（兼容裸启动）。

    规范位置由 build_review.token_file_path() 决定；build 只写一处时这里也只读一处。
    旧版默认位置 <temp>/review-l2-token 是兼容：build 仍会镜像一份在那里，
    SKILL.md 里裸跑 collect_server.py 的默认路径也是它。只有 REVIEW_TOKEN_FILE
    未显式指定时才尝试它，显式路径写错不应该被兼容路径掩盖。
    """
    env = os.environ if env is None else env
    if path:
        return [path]
    primary = token_file_path(env)
    paths = [primary]
    if not env.get("REVIEW_TOKEN_FILE"):
        legacy = os.path.join(tempfile.gettempdir(), build_review.DEFAULT_TOKEN_NAME)
        if os.path.normcase(legacy) != os.path.normcase(primary):
            paths.append(legacy)
    return paths


def resolve_token(env=None, path=None):
    """返回令牌字符串；拿不到就返回 None（env/path 参数只为测试）。"""
    env = os.environ if env is None else env
    token = (env.get("REVIEW_TOKEN") or "").strip()
    if token:
        return token
    for target in token_read_paths(env, path):
        try:
            with open(target, encoding="utf-8") as f:
                token = f.read().strip()
        except OSError:
            continue
        if token:
            return token
    return None


def _text(value, field, limit):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise PayloadError("%s 必须是字符串" % field)
    if len(value) > limit:
        raise PayloadError("%s 超长（%d > %d）" % (field, len(value), limit))
    return value


def _is_int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def clean_items(raw_items):
    """只保留白名单字段；类型/长度/重复 id 不合规就整单拒绝。"""
    if not isinstance(raw_items, list):
        raise PayloadError("payload needs items[]")
    if len(raw_items) > MAX_ITEMS:
        raise PayloadError("items 过多（%d > %d）" % (len(raw_items), MAX_ITEMS))
    # blocked_by 只需要指向本次 payload 里真实存在的条目（P2-1）：页面按 id
    # 大小标记阻塞，而 items 数组不保证升序，旧约束会把页面自己的合法提交拒掉。
    declared_ids = set()
    for raw in raw_items:
        if isinstance(raw, dict) and _is_int(raw.get("id")):
            declared_ids.add(raw.get("id"))
    items = []
    seen = set()
    for idx, raw in enumerate(raw_items, 1):
        if not isinstance(raw, dict):
            raise PayloadError("items[%d] 不是对象" % idx)
        extra = set(raw) - ITEM_FIELDS
        if extra:
            raise PayloadError("items[%d] 含未知字段: %s" % (idx, ", ".join(sorted(extra))))
        item_id = raw.get("id")
        if not _is_int(item_id):
            raise PayloadError("items[%d].id 必须是整数" % idx)
        if item_id in seen:
            raise PayloadError("items[%d].id 重复（%r）" % (idx, item_id))
        item_type = raw.get("type", "confirm")
        if item_type not in ITEM_TYPES:
            raise PayloadError("items[%d].type 不受支持: %r" % (idx, item_type))
        state = raw.get("state", "open")
        if state not in ITEM_STATES:
            raise PayloadError("items[%d].state 不受支持: %r" % (idx, state))
        blocked_by = raw.get("blocked_by")
        if blocked_by is not None and not _is_int(blocked_by):
            raise PayloadError("items[%d].blocked_by 必须是整数或 null" % idx)
        if blocked_by is not None and blocked_by == item_id:
            raise PayloadError("items[%d].blocked_by 不能指向自己" % idx)
        if blocked_by is not None and blocked_by not in declared_ids:
            # 跨字段校验（N9）：阻塞关系必须指向本次 payload 中真实存在的条目；
            # 不要求“在前面”——页面按 id 大小标记阻塞，数组顺序可能与 id 不同（P2-1）。
            raise PayloadError(
                "items[%d].blocked_by 必须是本次 payload 中存在的条目 id（收到 %r）"
                % (idx, blocked_by))
        if state == "block" and blocked_by is None:
            raise PayloadError("items[%d].state=block 必须带 blocked_by" % idx)
        assumed = raw.get("assumed_pass", False)
        if not isinstance(assumed, bool):
            raise PayloadError("items[%d].assumed_pass 必须是布尔值" % idx)
        if assumed:
            # 审计口径写的是 confirm + open；页面“全部通过”实际发的是 confirm + pass
            # （见 review.html 的 btnAllPass）。两种组合都放行，避免把真实提交判成
            # 400；计分只认 pass（open 仍算未表态，报告显示未填）。
            if item_type != "confirm":
                raise PayloadError(
                    "items[%d].assumed_pass 只对 confirm 有意义（type=%r）"
                    % (idx, item_type))
            if state not in ("pass", "open"):
                raise PayloadError(
                    "items[%d].assumed_pass 只能用在通过/未表态上（state=%r）"
                    % (idx, state))
        seen.add(item_id)
        items.append({
            "id": item_id,
            "type": item_type,
            "title": _text(raw.get("title"), "items[%d].title" % idx, MAX_TITLE),
            "state": state,
            "answer": _text(raw.get("answer"), "items[%d].answer" % idx, MAX_ANSWER),
            "blocked_by": blocked_by,
            "assumed_pass": assumed,
            "note": _text(raw.get("note"), "items[%d].note" % idx, MAX_NOTE),
        })
    # 成环检测（P3-A）：blocked_by 只校验“指向存在条目”，互指或多节点环会让
    # 报告写出“1 被 #2 阻塞 / 2 被 #1 阻塞”，读者无法判断真实依赖。
    edges = {it["id"]: it["blocked_by"] for it in items if it["blocked_by"] is not None}
    for start in edges:
        path = set()
        node = start
        while node in edges:
            if node in path:
                raise PayloadError("items 的 blocked_by 存在环（涉及 id %r）" % node)
            path.add(node)
            node = edges[node]
    return items


def summarize(items):
    counts = {"pass": 0, "fail": 0, "skip": 0, "block": 0, "open": 0, "assumed": 0}
    for it in items:
        counts[it["state"]] += 1
        if it["type"] == "confirm" and it["state"] == "pass" and it["assumed_pass"]:
            counts["assumed"] += 1
    return counts


def rebuild_report_text(payload, submitted_at):
    """按白名单字段重建人读报告，格式与页面 buildReport() 对齐。"""
    lines = []
    for it in payload["items"]:
        label = "%s. %s" % (it["id"], it["title"] or ("第 %s 条" % it["id"]))
        if it["state"] == "open":
            lines.append(label + " → （未填）")
            continue
        if it["type"] == "confirm" and it["state"] == "block":
            by = it["blocked_by"]
            lines.append(label + " → ⛔ 被 " + ("#" + str(by) if by else "前序") + " 阻塞，未执行")
            continue
        answer = it["answer"]
        if (it["type"] == "confirm" and it["state"] == "pass"
                and it["assumed_pass"] and "未实测" not in answer):
            answer = answer + "（未实测）"
        line = label + " → " + ITEM_STATES[it["state"]] + " " + answer
        if it["type"] != "text" and it["note"].strip():
            line += "\n   ⤷ " + it["note"].strip().replace("\n", "\n     ")
        lines.append(line)

    c = payload["summary"]
    out = [
        "【批阅】" + payload["title"],
        "模式：" + ("顺序" if payload["mode"] == "sequential" else "独立") + " · 共 %d 条" % len(payload["items"]),
        "",
        "\n".join(lines) if lines else "（没有条目）",
        "",
        "汇总：通过/已填 " + str(c["pass"]) +
        ("（其中未实测 %d）" % c["assumed"] if c["assumed"] else "") +
        " · 不通过 " + str(c["fail"]) + " · 被阻塞 " + str(c["block"]) +
        " · 待定 " + str(c["skip"]) + " · 未表态 " + str(c["open"]),
    ]
    open_ids = [str(it["id"]) for it in payload["items"] if it["state"] == "open"]
    if open_ids:
        out.append("未表态：" + "、".join(open_ids) + "（没填不代表通过）")
    # N9：页面 buildReport() 会提示“顺序模式跳步”，重建时用 focus 保留同一条警告，
    # 否则 JSON/文本落档后看不出“用户是从中间开始答的”。
    focus = payload.get("focus")
    if payload["mode"] == "sequential" and focus is not None:
        jumped = [it for it in payload["items"]
                  if it["id"] < focus and it["state"] == "open"]
        if jumped:
            # 区间必须按 id 取 min/max：items 数组允许乱序（P2-1），
            # 用 jumped[0]/jumped[-1] 会写出“第 2–1 条”这种倒置区间（P3-B）。
            lo, hi = min(j["id"] for j in jumped), max(j["id"] for j in jumped)
            out.append("注意：顺序模式下跳过了第 %s–%s 条仍未表态的步骤就往下答了。"
                       % (lo, hi))
    out.append("填写时间：" + submitted_at)
    return "\n".join(out)


def build_payload(data, now=None):
    """校验页面提交并重建权威 payload（不采纳页面给的 report_text/summary）。"""
    if not isinstance(data, dict):
        raise PayloadError("payload 必须是 JSON 对象")
    items = clean_items(data.get("items"))
    mode = data.get("mode")
    if mode not in ("sequential", "independent"):
        raise PayloadError("mode 必须是 sequential 或 independent")
    focus = data.get("focus")
    if focus is not None:
        if not _is_int(focus):
            raise PayloadError("focus 必须是整数或 null")
        if focus not in {it["id"] for it in items}:
            raise PayloadError("focus 必须指向 items 里已存在的 id（收到 %r）" % (focus,))
    payload = {
        "title": _text(data.get("title"), "title", MAX_TITLE),
        "id": _text(data.get("id"), "id", MAX_SLUG),
        "mode": mode,
        "generated_at": _text(data.get("generated_at"), "generated_at", MAX_GENERATED),
        "items": items,
        "focus": focus,
        "summary": summarize(items),
    }
    payload["report_text"] = rebuild_report_text(
        payload, time.strftime("%Y-%m-%d %H:%M", now or time.localtime()))
    return payload


def save_result(path, data):
    """原子写：先写同目录临时文件，再 os.replace 覆盖目标。"""
    folder = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".review-l2-result-", suffix=".json", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(data, f, ensure_ascii=False, indent=2)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return path


# 本机回环来源：页面也可能由本地静态服务器（http://127.0.0.1:<port>/）提供。
# Origin 不带路径，Referer 会带，所以路径部分可选。
_LOOPBACK_ORIGIN = re.compile(
    r"^https?://(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?(?:/.*)?$",
    re.IGNORECASE)


class Handler(BaseHTTPRequestHandler):
    # StreamRequestHandler.setup() 会把它设成连接 socket 的超时：
    # 半截 POST 最多阻塞 READ_TIMEOUT 秒，然后返回 408（单线程也因此有界）。
    timeout = READ_TIMEOUT

    @staticmethod
    def _origin_value_ok(value):
        """单个 Origin/Referer 值是否属于放行集合（审计 N13）。"""
        value = value.strip()
        return (value == "" or value.lower() == "null"
                or value.startswith("file://")
                or bool(_LOOPBACK_ORIGIN.match(value)))

    def _allowed_origin(self):
        """返回 (是否放行, 需要回显的 Origin 或 None)。

        - 没有 Origin（curl / 同源导航）→ 放行，不需要 CORS 头；
        - "null" / file://：file:// 页面是 opaque origin，浏览器送字面 null，
          拒绝它就等于废掉页面本身，必须保留并回显；
        - 本机回环 http(s) 来源 → 放行并回显；
        - 其它 http(s) 来源 → 拒绝（403）。

        Origin 只是粗筛，不是安全边界：本机进程可以伪造这些头；
        POST /submit 靠令牌，GET /health 靠 nonce 挑战-应答的 proof。
        """
        origin = (self.headers.get("Origin") or "").strip()
        if origin:
            if self._origin_value_ok(origin):
                return True, origin
            return False, None
        referer = (self.headers.get("Referer") or "").strip()
        if referer and not self._origin_value_ok(referer):
            return False, None
        return True, None

    def _token_ok(self):
        """X-Review-Token 与 server.token 常量时间比对（缺/错都是 False）。"""
        expected = getattr(self.server, "token", None) or ""
        expected = expected.encode("utf-8") if isinstance(expected, str) else b""
        provided = (self.headers.get("X-Review-Token") or "").encode("utf-8", "replace")
        return bool(expected) and hmac.compare_digest(expected, provided)

    def _send_headers(self, code=200, content_type="application/json", origin=None):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Cache-Control", "no-store")
        if origin:
            # 只回显允许的 Origin，不再无条件 Access-Control-Allow-Origin: *；
            # Private-Network 头也删掉（审计 N13）。
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Review-Token")
        self.end_headers()

    def _json(self, code, obj, origin=None):
        body = json.dumps(obj, ensure_ascii=True).encode("utf-8")
        self._send_headers(code, origin=origin)
        self.wfile.write(body)

    def _forbid_origin(self):
        self._json(403, {"ok": False, "error": "forbidden origin"})

    def do_OPTIONS(self):
        allowed, origin = self._allowed_origin()
        if not allowed:
            self._forbid_origin()
            return
        self._send_headers(204, origin=origin)

    def do_GET(self):
        allowed, origin = self._allowed_origin()
        if not allowed:
            self._forbid_origin()
            return
        parts = urlsplit(self.path)
        if parts.path != "/health":
            self._json(404, {"ok": False}, origin=origin)
            return
        # L3 挑战-应答：探测端只发随机 nonce，不发令牌；服务端证明自己持有令牌。
        nonce = (parse_qs(parts.query, keep_blank_values=True).get("nonce") or [""])[0]
        if not nonce:
            self._json(400, {"ok": False, "error": "nonce required"}, origin=origin)
            return
        token = getattr(self.server, "token", None) or ""
        self._json(200, {"ok": True, "service": "review-collect",
                         "version": VERSION,
                         "proof": health_proof(token, nonce)}, origin=origin)

    def do_POST(self):
        allowed, origin = self._allowed_origin()
        if not allowed:
            self._forbid_origin()
            return
        if self.path.split("?")[0] != "/submit":
            self._json(404, {"ok": False, "error": "not found"}, origin=origin)
            return
        if not self._token_ok():
            self._json(403, {"ok": False, "error": "bad token"}, origin=origin)
            return
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            n = 0
        if not valid_body_length(n):
            self._json(413, {"ok": False, "error": "bad length"}, origin=origin)
            return
        try:
            body = self.rfile.read(n)
        except (socket.timeout, TimeoutError):
            try:
                self._json(408, {"ok": False, "error": "body read timeout"}, origin=origin)
            except OSError:
                pass
            return
        except OSError:
            return
        if len(body) != n:
            self._json(400, {"ok": False, "error": "incomplete body"}, origin=origin)
            return
        try:
            data = json.loads(body.decode("utf-8"))
        except Exception:
            self._json(400, {"ok": False, "error": "bad json"}, origin=origin)
            return
        # P3-4 / A19：页面必须声明与收集器相同的协议版本；缺失或不匹配一律拒绝、不落盘。
        if isinstance(data, dict) and data.get("version") != VERSION:
            got = data.get("version")
            self._json(409, {"ok": False, "error": "version mismatch",
                             "expected": VERSION,
                             "got": got if isinstance(got, str) else None}, origin=origin)
            return
        try:
            payload = build_payload(data)
        except PayloadError as exc:
            self._json(400, {"ok": False, "error": str(exc)}, origin=origin)
            return

        self.server.latest = payload
        self.server.last_submit = time.time()
        self._json(200, {"ok": True, "received": len(payload["items"]),
                          "version": VERSION}, origin=origin)

    def log_message(self, *args):
        pass


def bind():
    last = None
    for port in PORTS:
        try:
            srv = HTTPServer(("127.0.0.1", port), Handler)
            return srv, port
        except OSError as exc:
            last = exc
    raise last


def main():
    token = resolve_token()
    if not token:
        sys.stderr.write(
            "ERROR: 没有回传令牌，拒绝启动。\n"
            "  build_review.py 会把令牌写在 --out 同目录（review-l2-token）；\n"
            "  启动本服务时把它的 TOKEN_FILE 传进来：REVIEW_TOKEN_FILE=<路径>，\n"
            "  或让 REVIEW_OUT 与页面同目录；也可用 REVIEW_TOKEN 直接指定。\n"
            "  当前解析到：%s\n"
            % token_file_path())
        sys.stderr.flush()
        return 2

    httpd, port = bind()
    httpd.token = token
    httpd.timeout = 1
    httpd.latest = None
    httpd.last_submit = None
    print("listening 127.0.0.1:%d" % port, flush=True)
    print("out=%s" % OUT, flush=True)
    print("token=%s" % token_read_paths()[0], flush=True)

    deadline = time.time() + TIMEOUT
    while time.time() < deadline:
        httpd.handle_request()
        if httpd.last_submit is not None and (time.time() - httpd.last_submit) >= GRACE:
            break
    httpd.server_close()

    if httpd.latest is None:
        print("timeout", flush=True)
        return 1

    saved = None
    try:
        saved = save_result(OUT, httpd.latest)
    except Exception as exc:
        saved = "write-failed:%r" % (exc,)

    print("=== RESULT_JSON_BEGIN ===", flush=True)
    print(json.dumps(httpd.latest, ensure_ascii=True), flush=True)
    print("=== RESULT_JSON_END ===", flush=True)
    text = httpd.latest.get("report_text") or ""
    if text:
        print("=== RESULT_TEXT_BEGIN ===", flush=True)
        print(text, flush=True)
        print("=== RESULT_TEXT_END ===", flush=True)
    print("=== SAVED ===", flush=True)
    print(saved, flush=True)
    print("=== DONE ===", flush=True)
    print("received", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
