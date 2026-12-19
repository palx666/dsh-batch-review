#!/usr/bin/env python
"""
把一份 JSON 清单渲染成可交互批阅页（HTML）或离线填写表（XLSX/CSV）。

用法:
    python build_review.py --data items.json
    python build_review.py --data items.json --out review/foo.html --open
    python build_review.py --data items.json --format xlsx --out review/foo.xlsx
    python build_review.py --data items.json --format csv  --out review/foo.csv

JSON 结构:
    {
      "id": "slug",
      "title": "标题",
      "subtitle": "副标题（可选）",
      "mode": "sequential" | "independent",
      "items": [
        {"id": 1, "type": "confirm", "op": "操作", "expect": "预期"},
        {"id": 2, "type": "choice", "label": "问题", "options": [{"v": "A", "t": "选项", "rec": true}]},
        {"id": 3, "type": "bool", "label": "问题", "boolLabel": "勾选文案"},
        {"id": 4, "type": "text", "label": "问题"},
        {"id": 5, "type": "scale", "label": "评分", "min": 1, "max": 5, "caps": ["低", "高"]}
      ]
    }

输出策略:
    1. 先写 --out（默认 review/<slug>.<ext>，相对当前目录）；
    2. 写不了（沙箱常见：子进程无工作区写权限）才回退到系统临时目录，
       并在 stderr 打印 WARNING —— 临时目录会被 DSH 重启清空，不能当持久文件用；
    3. HTML 的令牌 sidecar 是提交的必要条件：写在 --out 同目录（review-l2-token），
       写不进去就整体失败——绝不生成“能打开、但提交必然 403”的页面（审计 N5）。
       另把同一令牌镜像到旧版默认位置 <temp>/review-l2-token，兼容 SKILL.md 里
       裸跑 collect_server.py 的默认路径；启动时也可以直接
       REVIEW_TOKEN_FILE=<build 打印的 TOKEN_FILE> 锁定规范位置（审计 L8）。

字段校验:
    与 collect_server.py 共用同一组上限（MAX_ITEMS / MAX_TITLE / MAX_ANSWER / MAX_NOTE），
    id 必须是唯一整数，type 必须是 confirm/choice/bool/scale/text。超限在 build 阶段
    直接失败并指明第几条，避免“页面能填、提交 400”。
"""
import argparse
import csv
import io
import json
import os
import re
import secrets
import sys
import tempfile

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

HERE = os.path.dirname(os.path.abspath(__file__))
TEMPLATE = os.path.join(HERE, "..", "assets", "review.html")

# ---------------------------------------------------------------------------
# 字段契约（唯一来源）：collect_server.py 直接 import 这里的常量，两端不各写一份，
# 否则页面能填出来、服务端却 400（审计 N9）。
# ---------------------------------------------------------------------------
MAX_ITEMS = 1000
MAX_TITLE = 300
MAX_SLUG = 120
MAX_ANSWER = 4000
MAX_NOTE = 4000
MAX_GENERATED = 64
ITEM_TYPES = {"confirm", "choice", "bool", "scale", "text"}
# 页面 / 收集器协议版本（唯一来源，A19 / P3-4）：build 把它嵌入页面，collect_server 用它校验提交。
# 两者不匹配时页面拒绝提交并回退「复制结果」，收集器拒绝不匹配的 /submit。
PROTOCOL_VERSION = "2"


def js_json(obj):
    """序列化成能安全内联进 <script> 的 JS 字面量。

    - ensure_ascii=False 保留中文；
    - U+2028 / U+2029 在 JS 里是行终止符，原样输出会截断字符串（甚至语法错误），
      统一转成 \\u2028 / \\u2029；
    - "</" 换成 "<\\/"：否则 label/title/option 文本里的 </script> 会提前闭合
      <script> 标签（JSON 的 \\/ 与 / 等值，解析结果不变）。
    """
    text = json.dumps(obj, ensure_ascii=False)
    return (text.replace("\u2028", "\\u2028")
                .replace("\u2029", "\\u2029")
                .replace("</", "<\\/"))


def item_title(item):
    """与页面 titleOf() / render_csv() / render_xlsx() 同一口径的标题文本。"""
    return str(item.get("label") or item.get("op") or ("第 %s 条" % item["id"]))


def validate_items(data):
    """结构校验：条目数/标题/字段长度、id 整数且唯一、type 合法。

    这些输入即使能渲染成页面，提交时也会被 collect_server 400；所以在 build
    阶段就失败，并指明是第几条，而不是让用户填完才丢数据（审计 L1 / N9）。
    """
    items = data["items"]
    if len(items) > MAX_ITEMS:
        raise SystemExit("items 过多（%d > %d）" % (len(items), MAX_ITEMS))
    title = data.get("title")
    if title is not None:
        if not isinstance(title, str):
            raise SystemExit("title 必须是字符串（收到 %s）" % type(title).__name__)
        if len(title) > MAX_TITLE:
            raise SystemExit("title 超长（%d > %d）" % (len(title), MAX_TITLE))
    seen = set()
    for idx, it in enumerate(items, 1):
        if not isinstance(it, dict):
            raise SystemExit("items[%d] 不是对象（%s）" % (idx, type(it).__name__))
        if "id" not in it:
            raise SystemExit("items[%d] 缺少 id 字段" % idx)
        item_id = it["id"]
        if isinstance(item_id, bool) or not isinstance(item_id, int):
            raise SystemExit(
                "items[%d] 的 id 必须是整数（收到 %s: %r）"
                % (idx, type(item_id).__name__, item_id)
            )
        if item_id in seen:
            raise SystemExit(
                "items[%d] 的 id 与前面的条目重复（%r）" % (idx, item_id))
        seen.add(item_id)
        item_type = it.get("type", "confirm")
        if item_type not in ITEM_TYPES:
            raise SystemExit(
                "items[%d] 的 type 不受支持（收到 %r；允许 %s）"
                % (idx, item_type, ", ".join(sorted(ITEM_TYPES))))
        heading = item_title(it)
        if len(heading) > MAX_TITLE:
            raise SystemExit(
                "items[%d] 的标题超长（%d > %d）；collect_server 会拒绝整单"
                % (idx, len(heading), MAX_TITLE))
        for field, limit in (("answer", MAX_ANSWER), ("note", MAX_NOTE)):
            value = it.get(field)
            if value is None:
                continue
            if not isinstance(value, str):
                raise SystemExit("items[%d] 的 %s 必须是字符串" % (idx, field))
            if len(value) > limit:
                raise SystemExit(
                    "items[%d] 的 %s 超长（%d > %d）"
                    % (idx, field, len(value), limit))


TOKEN_FILE_ENV = "REVIEW_TOKEN_FILE"
DEFAULT_TOKEN_NAME = "review-l2-token"
FORMULA_PREFIXES = ("=", "+", "-", "@")


def token_file_path(env=None, out=""):
    """回传令牌 sidecar 的路径（build 与 collect_server 共用这一份实现）。

    优先级（审计 L8，全项目唯一口径）:
        1. REVIEW_TOKEN_FILE 显式指定；
        2. build 侧 --out 所在目录；
        3. REVIEW_OUT 所在目录；
        4. 系统临时目录。

    collect_server 没有 --out，只能走到 3/4；所以启动它时要么
    REVIEW_TOKEN_FILE=<build 打印的 TOKEN_FILE>，要么让 REVIEW_OUT 与 --out 同目录，
    否则两边会解析出不同的 review-l2-token。

    并发 build：sidecar 名固定，后写用 os.replace 原子覆盖先写（token_file_paths()
    里的兼容镜像同理）。build 先生成令牌、再写页面，所以页面存在时它的令牌至少
    落地过；两个 build 交叉时旧页面可能拿到新令牌 → 提交 403，但不会把 A 的答案
    静默记到 B 的批阅上（令牌只有一份，不存在“错绑成成功”）。
    """
    env = os.environ if env is None else env
    explicit = env.get(TOKEN_FILE_ENV)
    if explicit:
        return os.path.abspath(explicit)
    if out:
        return os.path.join(os.path.dirname(os.path.abspath(out)), DEFAULT_TOKEN_NAME)
    review_out = env.get("REVIEW_OUT")
    if review_out:
        folder = os.path.dirname(os.path.abspath(review_out))
        return os.path.join(folder, DEFAULT_TOKEN_NAME)
    return os.path.join(tempfile.gettempdir(), DEFAULT_TOKEN_NAME)


def token_file_paths(env=None, out=""):
    """build 实际要写的 sidecar 位置：第一项是规范位置，第二项是旧版兼容镜像。

    规范位置见 token_file_path()。额外镜像到 <temp>/review-l2-token 是兼容：
    旧版 build 一直写那里，SKILL.md 里裸跑 "python scripts/collect_server.py"
    的默认读取路径也是它；只写 --out 目录会让升级后的默认流程 403 丢答案。
    两处写同一个令牌；REVIEW_TOKEN_FILE 显式指定时只写那一处。
    并发 build 下两处都是“后写覆盖”，旧页面可能拿到新令牌 → 403，不会静默错绑。
    """
    env = os.environ if env is None else env
    primary = token_file_path(env, out=out)
    paths = [primary]
    if not env.get(TOKEN_FILE_ENV):
        legacy = os.path.join(tempfile.gettempdir(), DEFAULT_TOKEN_NAME)
        if os.path.normcase(legacy) != os.path.normcase(primary):
            paths.append(legacy)
    return paths


def new_token():
    return secrets.token_urlsafe(24)


def write_token_file(path, token):
    """原子写令牌文件（临时文件 + os.replace），尽量 0600。"""
    folder = os.path.dirname(os.path.abspath(path)) or "."
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".review-l2-token-", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            f.write(token + "\n")
        try:
            os.chmod(tmp, 0o600)
        except OSError:
            pass
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return path


FORMULA_LEADING = " \t\r\n\x00"


def formula_like(text):
    """是否公式注入候选：先剥掉开头的空白/控制符，再看首字符。

    直接 \" =SUM(...)\" 这种前导空白在 Excel 导入时会被 trim 掉，只判 text[:1]
    会漏掉；CSV 与 XLSX（openpyxl 的 data_type）两条路径共用这一个判断（审计 N8）。
    """
    return str(text).lstrip(FORMULA_LEADING)[:1] in FORMULA_PREFIXES


def safe_cell(value):
    """中和以 = + - @ 开头的单元格，避免 CSV/Excel 公式注入。

    CSV 没有“单元格类型”，只能加单引号前缀让表格软件按文本处理；前缀加在原文
    之前，前导空白不再被剥掉（撇号仍是单元格首字符）。判断本身仍先 lstrip，
    空白字符无法绕过；唯一例外是前导空白里含 CR/LF——留在单元格里会造出跨行
    单元格，朴素按行解析会被打断（P3-D），这类输入回退到剥空白。
    """
    text = "" if value is None else str(value)
    if formula_like(text):
        lead = text[: len(text) - len(text.lstrip(FORMULA_LEADING))]
        if "\r" in lead or "\n" in lead:
            return "'" + text.lstrip(FORMULA_LEADING)
        return "'" + text
    return text


_PLACEHOLDER = re.compile(r"/\*__(REVIEW_DATA|REVIEW_TOKEN|REVIEW_PATH|REVIEW_VERSION)__\*/")


def render_html(data, token="", path=None):
    """单遍替换模板占位符。

    替换进去的用户文字不能再次参与替换：否则审查者在标题里写一个字面量
    ``/*__REVIEW_TOKEN__*/`` 就会被二次替换成真正的令牌（页面里的 JSON 同时
    被破坏）。re.sub 的替换函数只在本遍扫描原模板，插入结果不再回扫。
    """
    with open(TEMPLATE, encoding="utf-8") as f:
        tpl = f.read()
    values = {"REVIEW_DATA": js_json(data), "REVIEW_TOKEN": js_json(token)}
    values["REVIEW_VERSION"] = js_json(PROTOCOL_VERSION)
    if path is not None:
        values["REVIEW_PATH"] = js_json(os.path.abspath(path))

    def fill(match):
        return values.get(match.group(1), match.group(0))

    return _PLACEHOLDER.sub(fill, tpl)


def render_csv(data):
    buf = io.StringIO()
    w = csv.writer(buf)
    w.writerow(["id", "type", "标题", "预期/说明", "状态(通过/不通过/待定/跳过)", "备注"])
    for it in data["items"]:
        title = item_title(it)
        sub = it.get("expect") or it.get("boolDesc") or ""
        w.writerow([it["id"], safe_cell(it.get("type", "confirm")), safe_cell(title), safe_cell(sub), "", ""])
    return buf.getvalue()


STATUS_CHOICES = "通过,不通过,待定,跳过"


def render_xlsx(data, out_path):
    """Write the checklist as .xlsx with a dropdown on the 状态 column.

    Requires openpyxl; the caller falls back to csv when it is missing, because
    the point of this file is "fill a large batch fast", not "add a dependency".
    """
    from openpyxl import Workbook
    from openpyxl.styles import Font
    from openpyxl.worksheet.datavalidation import DataValidation

    wb = Workbook()
    ws = wb.active
    ws.title = "批阅"
    ws.append(["id", "type", "标题", "预期/说明", "状态", "备注"])
    for cell in ws[1]:
        cell.font = Font(bold=True)
    for it in data["items"]:
        title = item_title(it)
        sub = it.get("expect") or it.get("boolDesc") or ""
        ws.append([it["id"], it.get("type", "confirm"), title, sub, "", ""])
    # openpyxl 会把 "=" 开头的字符串当公式写进去；显式标成文本（data_type="s"），
    # 保存后读回来仍是字面量。+ - @ 以及前导空白/控制符后的前缀同样按文本处理，
    # 与 CSV 的 safe_cell() 共用 formula_like()（审计 N8）。
    for row in ws.iter_rows(min_row=2, max_row=ws.max_row, min_col=1, max_col=4):
        for cell in row:
            if isinstance(cell.value, str) and formula_like(cell.value):
                cell.data_type = "s"

    dropdown = DataValidation(type="list", formula1='"%s"' % STATUS_CHOICES, allow_blank=True)
    dropdown.prompt = "选择：通过 / 不通过 / 待定 / 跳过"
    dropdown.error = "只能选：通过 / 不通过 / 待定 / 跳过"
    ws.add_data_validation(dropdown)
    dropdown.add("E2:E%d" % max(ws.max_row, 2))

    for col, width in zip("ABCDEF", (8, 10, 44, 44, 14, 30)):
        ws.column_dimensions[col].width = width
    ws.freeze_panes = "A2"
    wb.save(out_path)
    return out_path


def _atomic_write_text(target, body, encoding):
    """同目录临时文件 + os.replace：不会写穿预置的硬链接/符号链接（审计 N8）。"""
    folder = os.path.dirname(os.path.abspath(target)) or "."
    os.makedirs(folder, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix=".review-out-", suffix=".tmp", dir=folder)
    try:
        with os.fdopen(fd, "w", encoding=encoding, newline="") as f:
            f.write(body)
        os.replace(tmp, target)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    return target


def _fallback_target(slug, ext):
    """临时目录里的随机名（mkstemp 占位），不再用固定的 review-<slug>.<ext>。

    固定名可以被预置硬链接/符号链接，open(w) 会写穿到目标文件；随机名 +
    _atomic_write_text 的 os.replace 两层都堵住了这条路（审计 N8）。
    """
    folder = tempfile.gettempdir()
    os.makedirs(folder, exist_ok=True)
    fd, path = tempfile.mkstemp(
        prefix="review-%s-" % slug, suffix="." + ext, dir=folder)
    os.close(fd)
    return path


def write_text(body, out_path, slug, ext, encoding="utf-8"):
    attempts = []
    if out_path:
        attempts.append(os.path.abspath(out_path))
    attempts.append(None)  # None = 临时目录随机名，失败时才创建
    last = None
    for idx, target in enumerate(attempts):
        try:
            if target is None:
                target = _fallback_target(slug, ext)
            _atomic_write_text(target, body, encoding)
            if idx > 0:
                sys.stderr.write(
                    "WARNING: 无法写入 %s（%r）\n"
                    "WARNING: 已改写到临时目录 %s\n"
                    "WARNING: 临时目录在 DSH 重启时会被清空；需要长期留存请以 danger-full-access 重跑，"
                    "或让 agent 用文件工具把结果搬进工作区。\n"
                    % (attempts[0], last, target)
                )
                sys.stderr.flush()
            return target
        except Exception as exc:
            last = exc
    raise SystemExit("无法写入任何位置: %r" % (last,))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", required=True, help="JSON 清单路径")
    ap.add_argument("--out", default="", help="输出路径（默认 review/<slug>.<ext>）")
    ap.add_argument("--format", default="html", choices=["html", "xlsx", "csv"], help="输出格式（xlsx 需要 openpyxl，缺失时自动降级 csv）")
    ap.add_argument("--open", action="store_true", help="写完后用默认浏览器打开（仅 html）")
    args = ap.parse_args()

    with open(args.data, encoding="utf-8") as f:
        data = json.load(f)
    if not isinstance(data.get("items"), list) or not data["items"]:
        raise SystemExit("items 不能为空")
    validate_items(data)
    data.setdefault("id", "review")
    data.setdefault("mode", "independent")

    slug = "".join(ch if ch.isalnum() or ch in "-_" else "-" for ch in str(data["id"]))[:60] or "review"

    if args.format == "xlsx":
        out = args.out or os.path.join("review", slug + ".xlsx")
        try:
            final = render_xlsx(data, out)
        except ImportError:
            print("WARNING: 未安装 openpyxl（pip install openpyxl），已降级为 csv", file=sys.stderr)
            out = os.path.splitext(out)[0] + ".csv"
            final = write_text(render_csv(data), out, slug, "csv", encoding="utf-8-sig")
    elif args.format == "csv":
        out = args.out or os.path.join("review", slug + ".csv")
        body = render_csv(data)
        final = write_text(body, out, slug, "csv", encoding="utf-8-sig")  # BOM，方便 Excel 直接开
    else:
        out = args.out or os.path.join("review", slug + ".html")
        token = new_token()
        body = render_html(data, token, path=out)
        tok_paths = token_file_paths(out=out)
        tok_path = tok_paths[0]
        # 顺序不能反：先落 sidecar、再落页面。令牌写不进去就整体失败——
        # 否则页面能打开、提交却 403，用户填的答案会丢（审计 N5）。
        for path in tok_paths:
            try:
                write_token_file(path, token)
            except Exception as exc:
                sys.stderr.write(
                    "ERROR: 回传令牌文件写入失败：%s\n"
                    "ERROR:   %r\n"
                    "ERROR: 未生成页面（生成出来也提交不了）。\n"
                    "ERROR: 请把 --out 指到可写目录，或设 REVIEW_TOKEN_FILE=<可写路径>。\n"
                    % (path, exc))
                sys.stderr.flush()
                raise SystemExit(1)
        final = write_text(body, out, slug, "html")
        print("TOKEN_FILE:", tok_path)

    print("OUT:", final)
    print("ITEMS:", len(data["items"]))
    if args.format == "html":
        print("NEXT: 告诉用户用“在应用中打开”在浏览器里填；提交失败可用“复制结果”粘回。")
        print("NEXT: 启动 collect_server.py 时设 REVIEW_TOKEN_FILE=%s（或让 REVIEW_OUT 与该目录一致），"
              "否则 collector 找不到令牌。" % tok_path)
    elif args.format in ("xlsx", "csv"):
        print("NEXT: 用户在“状态”列下拉选 通过/不通过/待定/跳过，填完把文件发回；免逐条点选。")

    if args.open and args.format == "html":
        try:
            import webbrowser
            webbrowser.open("file:///" + final.replace("\\", "/"))
        except Exception as exc:
            print("OPEN-FAILED:", exc)


if __name__ == "__main__":
    main()
