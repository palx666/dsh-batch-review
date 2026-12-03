#!/usr/bin/env python
"""
L2 回传服务：页面点“提交给我”→ POST JSON → 回执 + 结果落盘 + stdout → 退出。

安全模型（P1-6）
    build_review.py 生成页面时生成随机令牌，写进页面（const REVIEW_TOKEN）并写
    sidecar 文件；本服务启动时必须拿到同一令牌，POST /submit 必须带
    X-Review-Token 头（hmac.compare_digest 比对），不匹配或缺失一律 403。
    Origin 只作为第二道粗筛：file:// 页面是 opaque origin（Origin: null），
    不能直接拒绝，因此真正拦住伪造提交的是令牌，不是 Origin。

协议
    GET  /health   → 200 {"ok":true,"service":"review-collect","version":"2"}
    POST /submit   → 200 {"ok":true,"received":<条目数>,"version":"2"}
                     body 必须含 items[]，头必须带 X-Review-Token
    OPTIONS *      → 204 + CORS 头（含 Access-Control-Allow-Private-Network: true）

行为
    - 端口从 REVIEW_PORTS 里按顺序挑第一个能绑的（默认 8777–8780），页面用同一组端口探测；
    - 收到第一次提交后再等 REVIEW_GRACE 秒（默认 10）：期间可改答案重提，只保留最后一次；
    - 服务端不信任页面给的 report_text / summary：按 items 字段白名单重建后写盘；
    - 结果用临时文件 + os.replace 原子写入 <TEMP>/review-l2-result.json，并打到 stdout；
    - 单线程同步处理，每个连接有 socket 读超时（REVIEW_READ_TIMEOUT，默认 10 秒），
      半截 POST 不会把 /health 或整个进程无限期卡住。

环境变量
    REVIEW_TOKEN        直接给出令牌（优先；适合测试或手动跑）
    REVIEW_TOKEN_FILE   令牌文件路径，默认与 REVIEW_OUT 同目录的 review-l2-token
    REVIEW_PORTS        默认 8777,8778,8779,8780
    REVIEW_OUT          存档路径，默认 <temp>/review-l2-result.json
    REVIEW_TIMEOUT      总共等多久，默认 900 秒
    REVIEW_GRACE        首次提交后再等多久收尾，默认 10 秒
    REVIEW_READ_TIMEOUT 单次请求 body 读取超时，默认 10 秒
"""
import hmac
import json
import os
import socket
import sys
import tempfile
import time
from http.server import BaseHTTPRequestHandler, HTTPServer

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

VERSION = "2"
PORTS = [int(p) for p in os.environ.get("REVIEW_PORTS", "8777,8778,8779,8780").split(",") if p.strip()]
OUT = os.environ.get("REVIEW_OUT") or os.path.join(tempfile.gettempdir(), "review-l2-result.json")
TIMEOUT = int(os.environ.get("REVIEW_TIMEOUT", "900"))
GRACE = int(os.environ.get("REVIEW_GRACE", "10"))
READ_TIMEOUT = float(os.environ.get("REVIEW_READ_TIMEOUT", "10"))
MAX_BODY = 1_000_000

# 提交内容的白名单与长度上限：超限/未知字段一律拒绝，不做“尽力保留”。
MAX_ITEMS = 1000
MAX_TITLE = 300
MAX_SLUG = 120
MAX_ANSWER = 4000
MAX_NOTE = 4000
MAX_GENERATED = 64
ITEM_TYPES = {"confirm", "choice", "bool", "scale", "text"}
ITEM_STATES = {"pass": "✅", "fail": "❌", "skip": "⏭", "block": "⛔", "open": "·"}
ITEM_FIELDS = {"id", "type", "title", "state", "answer", "blocked_by", "assumed_pass", "note"}


class PayloadError(ValueError):
    """提交结构不合法；消息会回给页面，也是测试的断言点。"""


def token_file_path(env=None):
    """令牌 sidecar 路径：REVIEW_TOKEN_FILE 优先，否则与 REVIEW_OUT 同目录。"""
    env = os.environ if env is None else env
    explicit = env.get("REVIEW_TOKEN_FILE")
    if explicit:
        return os.path.abspath(explicit)
    out = env.get("REVIEW_OUT")
    folder = os.path.dirname(os.path.abspath(out)) if out else tempfile.gettempdir()
    return os.path.join(folder, "review-l2-token")


def resolve_token(env=None, path=None):
    """返回令牌字符串；拿不到就返回 None（env/path 参数只为测试）。"""
    env = os.environ if env is None else env
    token = (env.get("REVIEW_TOKEN") or "").strip()
    if token:
        return token
    target = path or token_file_path(env)
    try:
        with open(target, encoding="utf-8") as f:
            token = f.read().strip()
    except OSError:
        return None
    return token or None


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
        seen.add(item_id)
        item_type = raw.get("type", "confirm")
        if item_type not in ITEM_TYPES:
            raise PayloadError("items[%d].type 不受支持: %r" % (idx, item_type))
        state = raw.get("state", "open")
        if state not in ITEM_STATES:
            raise PayloadError("items[%d].state 不受支持: %r" % (idx, state))
        blocked_by = raw.get("blocked_by")
        if blocked_by is not None and not _is_int(blocked_by):
            raise PayloadError("items[%d].blocked_by 必须是整数或 null" % idx)
        assumed = raw.get("assumed_pass", False)
        if not isinstance(assumed, bool):
            raise PayloadError("items[%d].assumed_pass 必须是布尔值" % idx)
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
    payload = {
        "title": _text(data.get("title"), "title", MAX_TITLE),
        "id": _text(data.get("id"), "id", MAX_SLUG),
        "mode": mode,
        "generated_at": _text(data.get("generated_at"), "generated_at", MAX_GENERATED),
        "items": items,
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


class Handler(BaseHTTPRequestHandler):
    # StreamRequestHandler.setup() 会把它设成连接 socket 的超时：
    # 半截 POST 最多阻塞 READ_TIMEOUT 秒，然后返回 408（单线程也因此有界）。
    timeout = READ_TIMEOUT

    def _origin_allowed(self):
        """第二道粗筛：只放行 file:// 页面（Origin 缺失 / "null" / file://）。

        file:// 是 opaque origin，浏览器会送字面 "null"，拒绝它就等于废掉页面本身，
        所以这里保持兼容；防伪造靠的是令牌（见 do_POST）。
        """
        for name in ("Origin", "Referer"):
            value = self.headers.get(name)
            if value is None:
                continue
            value = value.strip()
            if value == "" or value == "null" or value.startswith("file://"):
                continue
            return False
        return True

    def _send_headers(self, code=200, content_type="application/json"):
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, X-Review-Token")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.end_headers()

    def _json(self, code, obj):
        body = json.dumps(obj, ensure_ascii=True).encode("utf-8")
        self._send_headers(code)
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._send_headers(204)

    def do_GET(self):
        if self.path.split("?")[0] == "/health":
            self._json(200, {"ok": True, "service": "review-collect", "version": VERSION})
        else:
            self._json(404, {"ok": False})

    def do_POST(self):
        if self.path.split("?")[0] != "/submit":
            self._json(404, {"ok": False, "error": "not found"})
            return
        expected = getattr(self.server, "token", None)
        expected = expected.encode("utf-8") if isinstance(expected, str) else b""
        provided = (self.headers.get("X-Review-Token") or "").encode("utf-8", "replace")
        if not expected or not hmac.compare_digest(expected, provided):
            self._json(403, {"ok": False, "error": "bad token"})
            return
        if not self._origin_allowed():
            self._json(403, {"ok": False, "error": "forbidden origin"})
            return
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except (TypeError, ValueError):
            n = 0
        if n <= 0 or n > MAX_BODY:
            self._json(413, {"ok": False, "error": "bad length"})
            return
        try:
            body = self.rfile.read(n)
        except (socket.timeout, TimeoutError):
            try:
                self._json(408, {"ok": False, "error": "body read timeout"})
            except OSError:
                pass
            return
        except OSError:
            return
        if len(body) != n:
            self._json(400, {"ok": False, "error": "incomplete body"})
            return
        try:
            data = json.loads(body.decode("utf-8"))
        except Exception:
            self._json(400, {"ok": False, "error": "bad json"})
            return
        try:
            payload = build_payload(data)
        except PayloadError as exc:
            self._json(400, {"ok": False, "error": str(exc)})
            return

        self.server.latest = payload
        self.server.last_submit = time.time()
        self._json(200, {"ok": True, "received": len(payload["items"]), "version": VERSION})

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
            "  先运行 build_review.py 生成页面（默认会在 %s 写入令牌），\n"
            "  或用 REVIEW_TOKEN / REVIEW_TOKEN_FILE 指定同一个令牌。\n"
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
    print("token=%s" % token_file_path(), flush=True)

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
