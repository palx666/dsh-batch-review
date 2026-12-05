# Changelog

## 1.1.2 — 2026-12-04

### 新增

- 右上角面板收起 / 展开：收起后保留标题、进度条与「已填 x/N」，列表滚动位置不丢。
- 面板高度可拖拽：顶边手柄，向上变大、向下变小，钳制在 220px 到视口 90%。

### 修复：HTTP 授权与会话隔离

- 面板路由只接受回环对端（127/8、`::1`、IPv4-mapped 127/8），Host 用同一套归一化判断；移除 `allowNonLoopback`，配置文件里残留该键会被忽略并在启动时告警。
- `submit` / `cancel` 必须带当前 review id 与会话 id；轮询只在会话匹配时展示 pending。
- `GET /state?probe=token` 只返回令牌、不再带 pending；`/health` 不再返回 pending id；令牌比较改为常量时间。

### 修复：持久化边界

- `persist` 改为同目录临时文件 + 原子替换：硬链接目标不再被写穿，末级竞态窗口消除；父目录竞态作为 best-effort 边界写明。
- 拒绝 Windows 保留设备名（`NUL`、`COM1` 等）与 NTFS 备用数据流（`name:stream`）；写后校验目标为非空普通文件，不再把设备写入报告为成功。
- `..notes` 这类合法目录名、本机 admin share 的 UNC 写法不再被误判越界。

### 修复：HTML 回传

- 令牌 sidecar 写入失败即构建失败（不再生成必然 403 的页面）；build 与 collector 共用同一路径规则（`--out` 目录 → `REVIEW_OUT` → 临时目录），并兼容旧版临时位置。
- 页面探测改为挑战-应答（nonce + SHA-256 证明），探测不再发送令牌；`/health` 无证明不冒充在线通道。
- 预检只回显允许的 Origin，删除 `Access-Control-Allow-Origin: *` 与 Private-Network 头。
- 回退文件改随机名 + 原子替换；CSV/XLSX 公式中和按剥离空白后的首字符判断、原文保留（前导 CR/LF 例外，避免跨行单元格）。

### 修复：批阅契约与 CI

- build 与 collector 共享字段上限，校验 type 合法、id 唯一、标题与答案长度；`MAX_BODY` 提升到 40 MB，容纳上限内的合法提交。
- 服务端重建保留顺序模式跳步警告（区间按 id 排序），校验 `blocked_by` 指向本次提交中存在的条目（允许乱序 id）、拒绝成环，`assumed_pass` 只用于 confirm。
- CI 按 OS 固定测试数（Windows 167 / Linux 164），要求 `pass + skipped == tests`、`fail 0`、`cancelled 0`。

## 1.1.1 — 2026-11-29

### 修复

- 修复了循环等待时，Agent某些情况会在总上限时间前就提前结束面板、错误重发面板的问题。

### 变更

- 强化「调用 `batch_review` 前先写正文说明」的规则：写进系统提示、工具描述、技能铁律。
- 总等待时长现在会在默认时间上随条目数增长。

## 1.1.0 — 2026-11-14

> 远端只有 1.1.0 这一个 release（没有中间的 1.0.3–1.0.9）；本版汇总 1.0.1 以来的全部改动，下方各版本条目是各自的详细记录。

### 修复

- 修复了 PTC 模式下，面板会被默认等待规则强行掐断的问题。
- 修复了工具调用方在给选项自行编号时，面板重复编号和顺序混乱的问题。
- 修复了面板静默降级、多条目被截断的问题。
- 修复了相对 persist 落到 profile 目录的问题。

### 变更

- 优化了多选的调用逻辑。
- 现在默认 1 条也走批阅面板（相比原生多一栏备注、且不会被掐断），只在面板不在线 / 用户手动调高阈值时降级为原生面板。

### 已知

- batch_review 暂不支持 plan-review / 审批类 intent。

## 1.0.1 — 2026-11-07

### 修复

- **跨会话串台**：修复了提问面板在其他会话也一直显示的问题。
- **界面语言跟随**：英文界面下按钮现在能正常显示英文，切换语言设置时立即跟随。

### 变更

- `engines.dsh`：`>=0.2.1-rc.3 <=0.2.1-rc.5` → `>=0.2.1-rc.3 <=0.2.2`。

## 1.0.0 — 2026-11-01

First public release, merging the former `batch-review-tool` plugin and the
`batch-review-table` skill into one package.

### Tool

- `batch_review`: one call, one batch, structured `items[].{verdict,note,filled}`,
  `summary` and `report_text` back.
- Two surfaces, one contract: a single item uses the paged native card; 2+ items use the
  one-screen panel when its client half is mounted, and fall back to the card when it
  is not. The result's `surface` field says which one answered.
- Item types: `confirm`, `bool`, `choice`, `text`, `scale`.
- Multi-select: `multiSelect: true` on an item keeps every chosen label in `verdict`
  (joined by 、) and in the new `selected[]` array; the report lists them together.
- The third confirm state is now 待定 (formerly 未测); the HTML page and CSV header
  follow the same wording, and the client still tones the legacy 未测 label.
- Choice options render with A/B/C prefixes in the panel; fixed verdict/bool/scale
  sets do not.
- Fail-closed blanks: an unanswered item returns `filled: false` and is listed in the report.
- Cancelled sessions return `cancelled: true` with no items instead of throwing.
- Optional `persist` path writes the result as UTF-8 JSON (with `answered_at`) so verdicts
  survive the session; a write failure lands in `persist_error` and never loses the review.
- Item ids are validated and must be unique; duplicate ids would otherwise fold the
  wrong verdict, so the call is rejected before the user is asked.
- Host error codes are preserved on the thrown error (`code`, `cause`) instead of
  being flattened into a message.
- `header` is capped at 24 characters so a long id cannot crowd the card.
- Item cap: a review above `maxItems` (100 by default) is rejected with a
  split-the-batch message instead of being rendered. Tunables live in three
  layers, lowest first: built-in defaults, the `cordis.patch.yml` `config` block,
  then `~/.dsh/dsh-batch-review.config.json` written by the Settings section
  (Settings → left-nav “批阅面板”). A save writes only the keys that changed, so
  the cordis layer keeps applying to everything else. Hard limits: `maxItems`
  1–500, `virtualThreshold` 50–2000, `maxBodyBytes` 1 KB–128 MB.
- Panel rows above `virtualThreshold` (500 by default) render with
  `content-visibility: auto`: the browser skips layout/paint for off-screen rows
  while every row keeps its real height, so group headings and 全通过/全待定 keep
  working and nothing is clipped.
- The panel request body cap defaults to 64 MB and can be raised to 128 MB.
- The item detail line is 12px so the expectation reads as secondary text instead
  of competing with the title.
- Tool description no longer claims a "three or more" floor: the skill's routing rules
  decide which surface to use, and the tool itself accepts any item count.
- Tool description shortened (~390 → ~250 chars) since it is paid on every request.
- **Removed** the unused `mode: sequential | independent` parameter. The native card
  pages through items one at a time, so a per-item sequencing mode could not be
  honoured and the field only advertised behaviour it did not have.

### Settings

- New `lib/config.js` and a Settings → left-nav “批阅面板” section: edit
  `panelThreshold`, `maxItems`, `panelTimeoutMs` (plus the advanced
  `virtualThreshold`, `maxBodyBytes`, `allowExternalPersist`) without editing YAML
  and without a restart. Writes go to `~/.dsh/dsh-batch-review.config.json`.
- Per-option notes: a choice option's `d` renders beside its label; `v` is the
  stored value, not a note, so it is no longer shown as fallback text.
- The 重置 button says what it does: it fills the defaults in and saves them as
  explicit settings (which override the cordis layer). To hand a tunable back to
  the cordis layer, clear its input and save — the cleared field is sent as `null`
  and the stored override is dropped.

### Panel

- New client half (`lib/client.js`) registers a one-screen review panel in
  `conversation.input.dock`; the host half (`lib/panel.js`) serves
  `/api/batch-review/{state,submit,cancel,health}` and holds the single waiting review.
- Presence-gated: the tool only waits for the panel while it has polled within the last
  15 seconds (2.5× the idle poll interval plus the request timeout), so a missing client
  degrades to the native card instead of blocking.
- Every route checks the Host header against the loopback names the panel can be
  reached by (DNS-rebinding defence), cross-origin state changes are refused, the
  review id is checked on submit; a panel
  review times out after the configured base plus 6 s per item (capped at
  45 minutes; `PANEL_TIMEOUT`) and is reported as `cancelled: true`, never as a pass.
- Large batches: consecutive items with the same `group` (falling back to `header`)
  collapse under one heading, and each heading has 全通过 / 全待定 batch buttons. From
  50 items up the panel hints at the CSV/Excel path; 1000 items are not a panel job.
- Styling now matches the host question card (title 16px, options/detail/notes 14px,
  statistics 12px) so the paged card and the panel no longer look like different apps.
- Option buttons wrap inside the card instead of scrolling horizontally, and the note
  field follows the wrap.
- The panel is used from 2 items up (was 5).
- A reverse proxy or tunnel gets no panel: the routes only accept a loopback `Host`,
  so a GUI reached through one falls back to the native card. The browser console
  says so once — otherwise "the panel never appears" was undiagnosable.
- An item's explanation is folded into the native card's title (e.g. “重启 — 不白屏”)
  instead of using the host card's separate `detail` row: that row is indented 2px
  against the title's 24px header padding and keeps the primary colour, so it read
  as a line sticking out to the left of the title. The panel still renders the
  explanation on its own indented, secondary-coloured line.

### Internationalization

- English and Chinese ship in one package. The panel and the Settings section
  follow the GUI language through the host's locale service and switch without a
  reload; the client reports the active language on every `/state` poll, and the
  host (which has no locale service of its own) uses it for option labels,
  validation errors and `report_text`. Without a mounted panel the host falls
  back to Chinese.
- Confirm/bool options now carry a `tone` (`pass`/`fail`/`pending`/`yes`/`no`)
  next to their translated label, so the panel no longer recognises verdict
  buttons by their Chinese text.
- The skill ships `SKILL.md` (Chinese) and `SKILL.en.md` (English).
- `batch_review` accepts an explicit `lang` (`en`/`zh`) for the panel-less case
  (a script, or a host where the panel never mounted); without it the host uses
  the language the panel last reported, then Chinese. A tag the package does not
  ship (`fr`) falls through to that next preference instead of pinning Chinese, so
  an invalid explicit value cannot override a panel already showing English.
- Dictionaries register with the per-locale signature the client runner declares
  (`register(ns, locale, dict)`) and are retried when the locale service appears
  after the plugin applies; the disposers go back to `ctx.effect`. A re-entry
  guard keeps the retry from registering the dictionaries twice when the service
  is already present the first time the effect runs.
- Verdict tones fall back to the shipped label wording on a host that predates
  the `tone` field, so the group bulk buttons keep working there.
- Placeholders are substituted in a single pass (`tr`/`fillText`): text that
  itself contains `{total}` stays literal instead of being expanded again.

### Hardening

- Submit token: the panel hands a per-process token to the polling page through
  `GET /state`; a POST without it (or with a stale one) is refused with 403, so a
  cross-origin page cannot read the review or forge an answer even if it finds the route.
- The tool call's abort signal reaches the panel: an aborted call returns without
  destroying the review — a submit, an explicit cancel, or the total deadline still
  settles it, so a half-filled panel is not lost to a host deadline. A panel that
  answers `BUSY` for any other reason falls back to the native card instead of
  failing the call with "向用户提问失败：BUSY".
- `persist` is confined to the host process cwd subtree; writing elsewhere needs
  `allowExternalPersist: true` in the profile config. A refused path returns
  `persist_error` and the verdicts are still returned.
- Item ids must be strings or finite numbers: empty strings, booleans, objects and `NaN`
  are rejected with the item index (an empty id used to drop its answer silently).
  `scale` ranges that would render more than 100 options are rejected, and a `choice`
  option that is `null` or a bare string no longer crashes the mapping.
- Presence window widened to 15 s (was 6 s): one slow poll can no longer make a live panel
  look unmounted.
- HTML fallback: item ids are escaped in every DOM sink, `build_review.py` rejects
  non-integer ids and escapes U+2028/U+2029 (it already escaped `</`), and
  `collect_server.py` refuses POSTs whose Origin/Referer is not absent, `null` or
  `file://`.
- CI fails on a non-zero `fail`/`cancelled` count instead of trusting a pipeline's exit
  code, and asserts that reviewer text cannot close the page's inline `<script>`.

### Routing

- `lib/prompt.js` registers a short system-prompt section so the "use batch_review vs
  ask_user_question, a blank is never an approval" rule ships with the plugin instead of
  living only in one user's AGENTS.md. The section can be switched off with
  `injectRoutingRule: false` (Settings → Advanced → "Inject the routing rule into the
  system prompt"), which takes effect after a restart; the rule then lives in your own
  `AGENTS.md` and the tool is only reached when named explicitly.
- A panel review is bound to the session that asked for it: the client reports its
  session id on every poll and the host hides a pending review from any other session,
  so switching sessions (or workspaces) no longer shows someone else's review.

### Skill

- The `batch-review-table` skill is now bundled and registered by the plugin itself
  (`ctx.skills.registerProvider()`), so one `dsh plugin add` installs both halves.
- SKILL.md now documents what the card actually looks like (one question at a time,
  paged) and routes 10+ item reviews, overview reviews and persisted reviews to the
  HTML fallback instead of stuffing them into native cards.
- SKILL.md gained the previously undocumented pieces: the HTML result contract
  (`state` enum, `blocked_by`, `assumed_pass`, `summary`), the local collector protocol
  (ports, `/health`, `/submit`, CORS/Private-Network headers, grace window), a
  one-shot lifecycle warning (browser-only page, temp dir wiped on restart, copy-JSON
  fallback), and the CSV offline path (`--format csv`).
- `build_review.py`, `collect_server.py` and `assets/review.html` keep the same items
  schema; the review page now escapes item ids, and the collector only accepts
  `file://`-originated submissions.

### Packaging

- Renamed from `@local/batch-review-tool` to `dsh-batch-review`; added MIT license,
  `engines.dsh`, repository/keywords metadata, tests and CI.
