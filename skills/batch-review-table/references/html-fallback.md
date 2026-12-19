# HTML 批阅页（回退通道）

面板不可用、条目很多、或需要留档时使用本通道。脚本随技能安装，位于技能目录的 `scripts/`。

## 触发条件

- `batch_review` 不在工具列表里（`UNKNOWN_TOOL`）、调用失败或面板超时（`PANEL_TIMEOUT`）；
- 条目很多且批阅面板不可用（客户端未加载 / 用户不在会话页）；
- 需要把结果持久化成文件（JSON / CSV / Excel）留档。

> 面板本身是首选：默认阈值 1 下 `batch_review`（含单条）会自动走一屏面板，只有面板确实不可用才需要本通道。

## 动手前先告诉用户（一次性说清）

1. **页面要用浏览器打开**（［在应用中打开］），不要用应用内预览；
2. **别把页面放临时目录**：宿主重启会清空它，重启后表就没了——要留档就 `--out` 到工作区；
3. **［提交］失败不丢数据**：页面自带［复制结果］［下载 JSON］，把 JSON 贴回聊天即可；
4. 回传服务是**一次性的**：提交后 10 秒内可改可重交，之后进程退出；提交前关掉服务就没有回传通道。

## 步骤

```sh
python scripts/build_review.py --data items.json --out review/<slug>.html
# build 会打印 TOKEN_FILE；把它传给收集器（推荐，路径最明确）
REVIEW_TOKEN_FILE=review/review-l2-token python scripts/collect_server.py
```

- 输出 `WARNING` 说明 `--out` 写不了、回退到了临时目录（重启即清空），按上面第 2 条处理；
- 生成 HTML 时同时生成随机令牌：写进页面（`const REVIEW_TOKEN`），并原子写 sidecar。路径优先级：`REVIEW_TOKEN_FILE` > `--out` 所在目录 > `REVIEW_OUT` 目录 > 系统临时目录；未显式 `REVIEW_TOKEN_FILE` 时还会把同一令牌镜像到旧版默认 `<temp>/review-l2-token`，兼容裸启动 `collect_server.py`。先 build 再启动服务，顺序反了 `collect_server.py` 会打印 `ERROR: 没有回传令牌` 并以退出码 2 退出；
- 重新 build 会换新令牌：旧服务还在跑时用新页面提交会 403，重启收集器即可；
- 协议版本：build 把 `REVIEW_VERSION` 嵌进页面，值与收集器的 `VERSION` 同源（`build_review.PROTOCOL_VERSION`，当前 `"2"`）。探测 `/health` 时页面要求回包的 `version` 与 `REVIEW_VERSION` 相同；提交体带 `version`，收集器核对后才接收。两者不同（例如新页面配旧收集器、旧页面配新收集器）时**不能提交**：状态栏显示「回传通道：版本不匹配（页面 vX / 收集器 vY），请重新生成页面或用『复制结果』回传」；请用同一套构建重新生成页面并重启收集器，或直接用［复制结果］。升级协议时同时提升 `PROTOCOL_VERSION`，页面与收集器随同一版本发布；
- 收集器启动后打印 `listening 127.0.0.1:<port>` 和 `token=<令牌文件>`，页面自动探测同一组端口。探测用挑战-应答（`GET /health?nonce=...` 返回 `SHA-256(token+nonce)` 的 proof），**探测请求不带令牌**；抢占端口的进程看不到令牌，伪造不了 proof；
- 令牌是页面与收集器之间的共享秘密：同一用户能读页面源码或 sidecar 的进程可以算 proof、冒充收集器，也能把探测转发给真正的收集器做中继；挑战-应答只挡“读不到令牌的端口持有者”，**不是同用户隔离**；手工指定 `REVIEW_TOKEN` 时要用高熵值，否则可被离线猜解；
- 状态栏出现「回传通道：未验证 / 校验失败」时说明没有端口通过挑战（可能被占用 / 服务没起）：页面**不会盲提交**，直接提示「未找到可验证的回传通道：请启动 collect_server.py，或用［复制结果］回传」；启动服务后页面每 5s 自动重新探测；若通过 proof 但 `version` 不同，则显示「回传通道：版本不匹配（页面 vX / 收集器 vY）…」并回退［复制结果］，不把版本不同的服务当成提交成功；
- 提交前会对已验证端口**再做一次挑战**（复验失败 → 状态栏「回传通道：校验失败」并停止提交），把“验证后换手”的窗口缩到最小；
- 浏览器不支持 `crypto.subtle`（非安全上下文）时页面**不做任何提交**（也不盲提交），只提示「浏览器不支持校验，请用『复制结果』回传」；
- 提交失败就让用户用页面上的［复制结果］把 JSON 贴回来。

## 离线导出（不开浏览器）

用户更愿意在文件里改时，导 Excel（xlsx，状态列**自带下拉**：通过 / 不通过 / 待定 / 跳过）：

```sh
python scripts/build_review.py --data items.json --format xlsx --out review/<slug>.xlsx
```

没装 `openpyxl` 时脚本会提示并自动降级为 csv（仍可填写，只是没有下拉）；也可以显式 `--format csv`。

标题/说明以 `= + - @` 开头时会做公式注入中和：CSV 加单引号前缀（按文本处理），XLSX 显式标成文本单元格（不会当公式执行）。

填完把文件发回来即可。Excel/CSV 没有进度条 / 阻塞联动，适合条数多但逐条独立的场景。

## 回传协议（排错用）

| 项 | 行为 |
|---|---|
| 端口 | `REVIEW_PORTS`，默认 `8777,8778,8779,8780`，按序取第一个可绑的；页面用同一组端口探测 |
| 令牌 | `build_review.py` 用 `secrets.token_urlsafe(24)` 生成随机令牌，写进页面 `const REVIEW_TOKEN`，并原子写 sidecar：优先级 `REVIEW_TOKEN_FILE` > `--out` 目录 > `REVIEW_OUT` 目录 > 系统临时目录；未显式 `REVIEW_TOKEN_FILE` 时额外镜像到旧版默认 `<temp>/review-l2-token`。`collect_server.py` 启动时先读 `REVIEW_TOKEN` 环境变量，否则读上述路径（显式 `REVIEW_TOKEN_FILE` 找不到时不回退）；都没有 → 打印 `ERROR: 没有回传令牌` 并以退出码 2 退出 |
| `GET /health?nonce=<hex>` | `200 {"ok":true,"service":"review-collect","version":"2","proof":"<sha256(token+nonce) 的十六进制>"}`；缺/空 `nonce` → `400`。探测请求**不带** `X-Review-Token`：页面生成本地 nonce、用 WebCrypto 算同一 proof 比对，端口持有者看不到令牌，伪造不了 proof |
| `POST /submit` | 必须带 `X-Review-Token`：缺失/不匹配 → `403 {"ok":false,"error":"bad token"}`（`hmac.compare_digest` 比对）；body 必须含 `items[]` 且 `version` 等于收集器的 `VERSION`；成功返回 `200 {"ok":true,"received":<n>,"version":"2"}`；版本不同或缺失 → `409 {"ok":false,"error":"version mismatch","expected":"2","got":<收到的值或 null>}`，不落盘 |
| 结构校验 | items 元素只允许 `id/type/title/state/answer/blocked_by/assumed_pass/note` 八个字段，未知字段、未知 `type/state`、超长字符串、重复 id、超过 1000 条 → `400`；跨字段：`blocked_by` 只能引用前面已出现的 id、`block` 必须带 `blocked_by`、`assumed_pass` 只对 confirm 的 pass/open 有效。服务端按白名单**重建** `report_text`/`summary`，页面传的不被采纳；单请求 body 上限 40 MB（容纳 1000 条满字段） |
| `OPTIONS *` | `204` + CORS 头（`Access-Control-Allow-Headers` 含 `X-Review-Token`），只对允许的 Origin 回显；**不再发** `Access-Control-Allow-Private-Network` |
| Origin | 只放行无 Origin、`null`、`file://...`、本机回环（`127.0.0.1` / `localhost` / `[::1]`），其它 http(s) 来源 → `403`。Origin 可被本机进程伪造，**不是安全边界**：探测证明靠 proof，提交靠令牌 |
| 无验证端口 | 页面**不盲提交**：没有端口通过挑战、或提交前复验失败 → 直接停止并提示「未找到可验证的回传通道：请启动 collect_server.py，或用［复制结果］回传」；状态栏「未验证」/「校验失败」 |
| 版本不匹配 | 页面校验 `/health` 回包的 `version` 必须等于页面内嵌的 `REVIEW_VERSION`：不同 → 状态栏「回传通道：版本不匹配（页面 vX / 收集器 vY）…」，不认该端口、不提交，提示重新生成页面或用［复制结果］回传；`/submit` 回执版本不同也不算提交成功。收集器对 `version` 缺失/不同的 `/submit` 回 `409` 且不保存 |
| 收尾 | 首次提交后再等 `REVIEW_GRACE`（默认 10s），只保留最后一次；结果原子写 `REVIEW_OUT`（默认 `<temp>/review-l2-result.json`）：先写同目录临时文件再 `os.replace`，不会穿透预置的硬链接/符号链接 |
| 超时 | 总时长 `REVIEW_TIMEOUT`（默认 900s）内没有提交 → 打印 `timeout`，退出码 1；单次请求 body 读取 `REVIEW_READ_TIMEOUT`（默认 10s，单线程所以并发有界），半截 POST 返回 `408`，不会让 `/health` 或整个进程卡死 |

## 结果契约（HTML 回退提交的 JSON）

```json
{
  "title": "验收：…", "id": "slug", "mode": "sequential | independent",
  "focus": 3,
  "generated_at": "ISO-8601",
  "items": [
    { "id": 1, "type": "confirm", "title": "…", "state": "pass | fail | skip | block | open",
      "answer": "用户选/填的文本", "blocked_by": 2, "assumed_pass": false, "note": "备注" }
  ],
  "summary": { "pass": 0, "fail": 0, "skip": 0, "block": 0, "open": 0, "assumed": 0 },
  "report_text": "【批阅】…可直接贴回聊天"
}
```

- `state`：`pass` 通过 / `fail` 不通过 / `skip` 待定 / `block` 被前一条阻塞 / `open` 未表态；
- `bool` 条目：页面是「是 / 否」两个按钮，不是勾选框；`answer` 为 `"是"` / `"否"` / 空。取消选择写 `null`（不是 `false`），只有明确点「否」才是 `false`；`state` 仍是 `pass`（已填）/ `open`；
- `assumed_pass: true` = 用户点了［全部通过］/［剩余视为通过］但没逐条实测；**顺序与独立两种模式一致**，转述时必须说明（服务端重建 `report_text` 时也会补「（未实测）」）；
- `blocked_by`：顺序模式下被哪条阻塞（1-based id，必须是前面已出现的条目）；
- `focus`：顺序模式下用户最后停留的条目 id（可为 `null`）；服务端据此在 `report_text` 里重建“跳过了第 a–b 条”的提示；
- `report_text` 由服务端按 `items` 重建（页面传的不采信），最省事是直接读它；需要逐条处理再读 `items`。
