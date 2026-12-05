# dsh-batch-review

[![ci](https://img.shields.io/github/actions/workflow/status/palx666/dsh-batch-review/ci.yml?branch=main&label=ci&style=flat-square)](https://github.com/palx666/dsh-batch-review/actions/workflows/ci.yml) [![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

[English](README.en.md) | [中文](README.md)

## Overview

Multi-item review for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): the upgraded version of the native question card, built to improve how an agent asks the user to confirm, choose, or approve multiple things at once. A review panel can hold several groups or items; the user answers by clicking options or typing text — in bulk or one by one — and structured results come back to the agent without breaking the workflow.

## Hard rule: if the user owes a decision, call `batch_review`

**The plugin injects this rule automatically — no setup needed.** It registers a `dsh-batch-review:routing` section in the system prompt (present on every request) and ships a `batch-review-table` skill carrying the same judgement.

- **Whenever the user owes an answer** — a confirmation, a choice, an approval, a rejection, a rating, a comment — give them a clickable surface instead of asking in prose.
- **Whenever the user owes a decision → `batch_review`** — a single item also uses the panel (default threshold 1); **only plan approval / host approval prompts** → `ask_user_question` (only the native API can emit those intents; `batch_review` cannot render them).
- **An unanswered item is not an approval**: `filled: false` must be followed up, never assumed passed.

**Prefer not to have it injected?** Settings → left-nav Batch review → Advanced, clear "Inject the routing rule into the system prompt" (equivalently `injectRoutingRule: false`); it takes effect after a **restart**. Nothing is written to the system prompt then — and you should **keep the rule yourself**: state in your own `AGENTS.md` **when `batch_review` should be used** (ordinary decisions take `batch_review`; only plan approval / approval prompts take `ask_user_question`), otherwise the agent will not reach for the tool on its own (it still works when you name it explicitly).

## How it works

One `batch_review` tool call hands the agent's checklist to the Web UI — the one-screen panel in the input dock by default (panel threshold 1, so a single item uses it too; the native card is only the fallback when the panel is offline) — and returns one structured result: a verdict and a note per item, plus a ready-to-read report. The panel is served by the host's own web server under `/api/batch-review/*`, so there is no separate app to open and no extra port — and a blank item never counts as approved. Drag the grip on the panel's top edge to make it taller or shorter, so a long review does not have to be scrolled row by row.

```text
agent → batch_review({ title, items: [6 items] })
      → one-screen panel (default threshold 1, panel mounted) or native cards (degraded)
      → { items:[{verdict,note,filled}], summary, report_text }
```

## What it does

- **`batch_review` tool.** The agent sends the whole batch in one call. Each item becomes one `AskUserQuestionItem` (on the panel by default); the answers come back as `items[].{id,title,type,verdict,note,filled}` plus `summary` and a `report_text` the model can paste into its reply.
- **Fail-closed blanks.** An item the user skipped or left blank returns `filled: false`. The report lists it under "Not answered" with the explicit note that it is not a pass. A cancelled session returns `cancelled: true` and no items at all — never a silent pass.
- **Five item types.** `confirm` (Pass / Fail / Pending), `bool`, `choice`, `text`, `scale`.
- **Multi-select on request.** Set `multiSelect: true` on any item that accepts more than one label; the answer keeps every label in `verdict` (joined with `、`) and in the new `selected[]` array.
- **Bundled skill.** The package also registers the `batch-review-table` skill (decision-channel routing: when to use `ask_user_question` vs `batch_review` vs a full HTML page) so one install covers both halves.
- **HTML fallback.** For large reviews or when a persisted result is needed, the skill ships a self-contained `review.html` + `build_review.py` + `collect_server.py`.

## Relationship to native cards

`batch_review` builds on DSH's native question cards — think of it as the upgraded version: it fully replaces the native card in normal use, and only falls back to the card in specific cases (the panel call fails, a manual setting, and so on). If you want the native card for small batches, raise the panel trigger threshold in Settings.

The panel polls `GET /api/batch-review/state` only while it is mounted; if it is not (the user is on another page, the client bundle is not loaded, or the host has no web server), `batch_review` degrades to the native card instead of blocking. The returned `surface` field says which one answered.

Both surfaces return the same contract — `items[].{verdict,note,filled}`, `summary`, `report_text` — so the skill and the agent do not care which one was used.

A review belongs to the **session that asked for it**: switching to another session or workspace does not show someone else's pending review.

## Settings

Settings → left-nav Batch review has three basic settings:

| Setting | Default | Range | What it does |
|---|---|---|---|
| Panel threshold | 1 | 1–100 | Item count from which the panel takes over; the default 1 means everything uses the panel — set it to 2+ to send small batches to the native card |
| Item cap | 100 | 1–500 | Most items in one review; above that the call is rejected with a split-the-batch message and nothing renders |
| Timeout (ms) | 15 min | 1 s – 24 h | Base budget for one review to stay on the panel; the effective ceiling is this base plus 6 s per item, capped at 45 min (a larger configured base is respected). A timeout comes back as cancelled (never a pass). One tool call waits only ~90 s, then returns `pending: true` + `review_id`; call again to resume |

Under **Advanced** there are also `virtualThreshold`, `maxBodyBytes`, `allowExternalPersist` and `injectRoutingRule` (whether the routing rule is injected into the system prompt). The panel **only serves loopback peers**: the former `allowNonLoopback` option is gone; a leftover key in the config file is ignored and logged at startup, and a GUI reached through a reverse proxy or tunnel gets no panel. These **rarely need changing**; check the effect before you touch them.

## Install

**Requirements**: DeepSeek Harness `>=0.2.1-rc.3 <0.2.2 || >=0.2.2-rc.1 <=0.2.2` (0.2.2-rc.1 and newer prereleases included; host APIs and client slots checked on 0.2.2-rc.1, no full manual re-test), Node.js `>=20`. No runtime dependencies, no build step — plain ESM.

```sh
# the current release (recommended for reproducibility; the tag points at the shipped commit)
dsh plugin --profile <profile> add github:palx666/dsh-batch-review#v1.1.2

# or the pinned tarball
dsh plugin --profile <profile> add https://github.com/palx666/dsh-batch-review/archive/refs/tags/v1.1.2.tar.gz
```

> `main` may lag behind the tags (the release flow commits first, then tags); installing `github:palx666/dsh-batch-review` without a ref gets whatever `main` currently is, not necessarily the latest release. If the marketplace entry uses a tarball, the Release asset is authoritative.

Restart the host (`dsh web` / the desktop app) so the plugin loads. To verify, check that the agent's tool list contains `batch_review`.

## Usage

```json
{
  "title": "Acceptance: file copy / download buttons",
  "persist": "review/acceptance.json",
  "items": [
    { "id": 1, "type": "confirm", "op": "Restart DSH and reload the page", "expect": "No white screen" },
    { "id": 2, "type": "choice", "label": "Connection mode", "options": [{ "v": "A", "t": "Direct 18080" }, { "v": "B", "t": "Via DSH subagent" }] },
    { "id": 3, "type": "bool", "label": "Keep the gateway task resident", "boolDesc": "Accept" },
    { "id": 4, "type": "scale", "label": "Overall rating", "min": 1, "max": 5 },
    { "id": 5, "type": "text", "label": "Describe anything that looked off" }
  ]
}
```

A relative `persist` path resolves against the **agent workspace** (falling back to the host process cwd when the host exposes none); writes are confined to the workspace / process cwd subtree unless `allowExternalPersist` is enabled in Settings.

Result (truncated):

```json
{
  "cancelled": false,
  "items": [
    { "id": "1", "type": "confirm", "verdict": "Pass", "note": "", "filled": true },
    { "id": "3", "type": "bool", "verdict": "", "note": "", "filled": false }
  ],
  "summary": { "total": 5, "filled": 4 },
  "persisted": "/abs/path/review/acceptance.json",
  "report_text": "[Batch review] Acceptance: file copy / download buttons\n5 items · 4 answered · 1 open\n…\nNot answered: 3 (a blank is never a pass; ask again)"
}
```

Rules the tool enforces for the model:

- `items` must be a non-empty array and `id`s must be unique — answers are folded back by id, so a duplicate is rejected instead of silently overwriting;
- `persist` (optional) writes the result as UTF-8 JSON so the verdicts survive the session; the returned `persisted` field holds the absolute path, and a write failure lands in `persist_error` without affecting the review result;
- the tool suspends until the user answers; the model must not call it twice for the same batch;
- `filled: false` must be followed up, never read as approval;
- `cancelled: true` means there is no verdict at all — re-ask.

## Large batches

Three channels, one per size range: **panel → HTML review page → Excel sheet**.

- The panel groups **consecutive** items by `group` (falling back to `header`); every group heading carries a Clear button, and a group of confirm items also gets the Pass / Fail / Pending batch buttons (only the verdict types the group actually offers — bool/choice/scale groups show none of these). A 100-item batch is workable when the agent sorts it into groups first; a flat 100-item list is not.
- **From 50 items up** the panel shows a hint pointing at the Excel sheet. `build_review.py --format xlsx` writes a sheet whose status column already has a dropdown (通过 / 不通过 / 待定 / 跳过), which suits dozens to a thousand rows — clicking through the HTML page a thousand times is not viable, while Excel takes a dropdown plus a drag-fill.
- xlsx needs `openpyxl`; without it the script says so and **falls back to csv** automatically (fillable, just no dropdown).
- Item `group` is optional and free-form; the agent decides the split.

## What ships in the package

| Path | Purpose |
|---|---|
| `index.js` | Host plugin: registers the tool, the skill provider and the panel routes |
| `lib/tool.js` | Item validation, `AskUserQuestionItem` mapping, answer folding, report, panel/card routing |
| `lib/panel.js` | Panel channel: one waiting review, `/api/batch-review` routes, presence |
| `lib/client.js` | Browser half: the one-screen review panel in `conversation.input.dock` |
| `lib/prompt.js` | System-prompt routing section (batch_review vs ask_user_question) |
| `lib/skill.js` | Skill provider for the bundled `batch-review-table` skill |
| `lib/config.js` | Three-layer config parsing and validation (defaults / cordis / settings file) |
| `lib/i18n.js` | English/Chinese dictionaries, placeholder substitution, error localisation |
| `skills/batch-review-table/SKILL.md` | Decision-channel routing rules and the HTML fallback workflow |
| `skills/batch-review-table/SKILL.en.md` | English skill (same judgement as `SKILL.md`) |
| `skills/batch-review-table/references/html-fallback.md` | HTML fallback details (protocol, result contract, xlsx/csv export) — read only when needed |
| `skills/batch-review-table/assets/review.html` | Self-contained review page (progress, paging, “only unfinished”, copy/download JSON) |
| `skills/batch-review-table/scripts/build_review.py` | Render a review page (or an xlsx/csv sheet) from an items JSON |
| `skills/batch-review-table/scripts/collect_server.py` | Local 127.0.0.1 collector: page → `POST /submit` → result file + stdout |
| `locale/zh.json`, `locale/en.json` | Dictionaries for the host locale service (used when the client switches language) |
| `cordis.patch.yml` | Plugin declaration (bundle patch, read at install time) |

## Languages

English and Chinese are both supported, defaulting to the GUI language and switching without a reload. The skill ships `SKILL.md` (Chinese) and `SKILL.en.md` (English).

## Known limitations

- **The panel needs its client half.** It lives in `conversation.input.dock` and only polls while mounted. A host without `webServer`, a client build that does not load the bundle, or a user on another page all mean “no panel”, and the tool degrades to the native card rather than waiting forever.
- **The native card has no resume.** Its wait is one-shot; in PTC mode a host execution budget (e.g. `run_code`'s 2-minute default) can cut it off before the user answers — one more reason everything now defaults to the panel.
- **The panel only accepts a loopback peer and a loopback Host.** Its routes first refuse a non-loopback TCP peer, then any `Host` that does not normalise to loopback (`localhost`, all of `127/8`, `::1`, IPv4-mapped `::ffff:127.x.x.x`, or the address the socket itself is bound to); a GUI reached through a reverse proxy or tunnel gets no panel — the tool falls back to the native card and no verdict is lost. The browser console says so once.
- **On the native card, the explanation is part of the title.** `expect` / `boolDesc` / `detail` are appended to the title with an em dash (“重启 — 不白屏”) rather than sent as the card's own `detail` row: that row is indented 2px against the title's 24px header padding and keeps the primary colour, so it read as a line sticking out to the left of the title. The panel still shows the explanation on its own indented, secondary-coloured line.
- **Native cards are root-agent only.** `userQuestions.ask()` accepts only the live runtime root, so a subagent that lands on the native card fails with `DELEGATED_CALLER`. The panel path does not go through that host call, so a subagent can still ask through the panel while it is mounted.
- **Persistence is opt-in.** Nothing about a review is written to disk by default; pass `persist: "<path>"` and the verdicts are saved as UTF-8 JSON (the returned `persisted` field is the absolute path actually written). `persist` is confined to the agent workspace / host process cwd subtree unless the profile sets `allowExternalPersist: true`. Without `persist`, a session that ends mid-review returns `cancelled: true` and the batch must be asked again. The Settings section keeps its own config file (see the cap entry below).
- **Item cap (100 by default).** A review above it is **rejected** with a message telling the caller to split the batch; nothing renders. To change the cap, see [Settings](#settings).
- **Large batches skip off-screen paint.** Above `virtualThreshold` rows the panel applies `content-visibility: auto`, so the browser skips layout and paint for rows outside the viewport while every row keeps its real height — no fixed row height, nothing clipped. The defaults (`maxItems: 100`, `virtualThreshold: 500`) keep this path off; lower `virtualThreshold` in Settings → Advanced to exercise it.
- **Chinese is only the fallback.** With no panel report and no explicit `lang`, option labels (`confirm`: 通过 / 不通过 / 待定, `bool`: 是 / 否) and `report_text` fall back to Chinese. Anywhere else they follow the UI language, or the `lang` argument.
- **Theme tokens only.** Native cards are styled entirely by DSH; the panel's own CSS uses `--dsw-*` theme tokens exclusively (no literal colors), so it follows the host's light/dark switch. Verified readable on DSH `0.2.1-rc.5` with orca-maid 0.1.1, maid-atelier 0.1.9, orca-link 0.1.9, deep-whale-manager 0.1.8 and maid-whale-webui 0.1.1 (DeepSeek Cloud Paper).

## Security boundaries

- **The session id is UI isolation, not user authentication.** A review is shown only to the session that asked for it, but it is not a cross-user permission control: another session or page of the same DSH user can still reach the local routes' responses.
- **Same-user local processes can reach the local routes.** `/api/batch-review/*` is served by the host webServer and, by default, accepts only loopback peers (`127.0.0.1` / `::1` / IPv4-mapped). Other programs running as the same user on the same machine can call these routes; putting the GUI behind a reverse proxy or tunnel does not make the panel reachable (loopback only). For remote reviews, use a separate scheme with network authentication rather than relying on the Host header.
- **The HTML collector trusts only a page it generated locally.** `collect_server.py` authenticates submissions with a one-shot token embedded in the page; do not expose the collector port to a LAN and do not hand a generated page to someone you do not trust.
- **Settings file.** `$DSH_HOME/dsh-batch-review.config.json` (default `~/.dsh/dsh-batch-review.config.json`). Uninstalling the plugin leaves it in place, and it never removes results you wrote with `persist`.
- **The routing rule is injected by default.** `injectRoutingRule` writes "use batch_review when the user owes a decision" into the system prompt; text-only users can switch it off, or edit the injected text in `lib/prompt.js` locally to narrow the trigger.

## Development

```sh
node --test     # mapping, folding, report and plugin registration (Node 20/22/24)
python -m unittest discover -s skills/batch-review-table/scripts -p 'test_review_collect.py' -v   # collector
```

The HTML fallback has its own smoke path:

```sh
python skills/batch-review-table/scripts/build_review.py --data examples/items.json --out review/demo.html
python skills/batch-review-table/scripts/build_review.py --data examples/items.json --format xlsx --out review/demo.xlsx
python skills/batch-review-table/scripts/collect_server.py   # then open review/demo.html
```

## Upgrade and uninstall

```sh
# upgrade: install the new tag (read the CHANGELOG first)
dsh plugin --profile <profile> add github:palx666/dsh-batch-review#v1.1.2

# uninstall
dsh plugin --profile <profile> remove dsh-batch-review
```

Uninstalling leaves `$DSH_HOME/dsh-batch-review.config.json` in place and never removes results you wrote with `persist`. To reset the settings, press 重置 in the Settings section, or delete that file and restart.

## License

MIT — see [LICENSE](LICENSE).

## Built with

Built with [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh): the tool, the panel and the skill are written against its host APIs.
