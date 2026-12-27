# dsh-batch-review

[![ci](https://img.shields.io/github/actions/workflow/status/palx666/dsh-batch-review/ci.yml?branch=main&label=ci&style=flat-square)](https://github.com/palx666/dsh-batch-review/actions/workflows/ci.yml) [![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

[English](README.en.md) | [中文](README.md)

## Overview

Multi-item review for [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness): the upgraded version of DSH's own question card, built to improve how the agent asks the user to confirm, choose, or approve multiple things at once. A review panel can hold several groups or items; the user answers by clicking options or typing text — in bulk or one by one — and structured results come back to the agent without breaking the workflow.

## Hard rule: if the user owes a decision, call `batch_review`

**The plugin injects this rule automatically — no setup needed.** It registers a `dsh-batch-review:routing` section in the system prompt (present on every request) and ships a `batch-review-table` skill carrying the same judgement.

- **Whenever the user owes an answer** — a confirmation, a choice, an approval, a rejection, a rating, a comment — give them a clickable surface instead of asking in prose.
- **Whenever the user owes a decision → `batch_review`** — a single item also uses the panel (default threshold 1); **only plan approval / DSH approval prompts** → `ask_user_question` (only the native API can emit those intents; `batch_review` cannot render them).
- **An unanswered item is not an approval**: `filled: false` must be followed up, never assumed passed.

**Prefer not to have it injected?** Settings → left-nav Batch review → Advanced, clear "Inject the routing rule into the system prompt" (equivalently `injectRoutingRule: false`); it takes effect after a **restart**. Nothing is written to the system prompt then — and you should **keep the rule yourself**: state in your own `AGENTS.md` **when `batch_review` should be used** (ordinary decisions take `batch_review`; only plan approval / approval prompts take `ask_user_question`), otherwise the agent will not reach for the tool on its own (it still works when you name it explicitly).

## What it does

One `batch_review` call hands the agent's checklist to the panel; once the user has answered, it returns one structured result: a verdict and a note per item, plus a `report_text` the model can paste into its reply. The panel is served by DSH's own web server, so there is **no separate app to open and no extra port**.

```text
agent → batch_review({ title, items: [6 items] })
      → one-screen panel (default threshold 1, panel mounted) or DSH's own question card (degraded)
      → { items:[{verdict,note,filled}], summary, report_text }
```

- **The panel by default.** The default threshold is 1, so a single item uses the panel too. When the panel is offline (you are on another page, the client bundle is not loaded, DSH is not serving a web interface) it switches to DSH's own question card instead of blocking, and the returned `surface` says which one answered. To send small batches to the question card, raise the panel threshold in Settings.
- **One contract for both surfaces.** `items[].{verdict,note,filled}`, `summary`, `report_text` — so the skill and the agent do not care which one was used.
- **Fail-closed blanks.** An item the user skipped or left blank returns `filled: false`, and the report lists it under "Not answered" with the explicit note that it is not a pass. A cancelled session returns `cancelled: true` — never a silent pass.
- **Five item types.** `confirm` (Pass / Fail / Pending), `bool`, `choice`, `text`, `scale`. Set `multiSelect: true` on an item to accept more than one label; the answer keeps every label in `verdict` (joined with a comma in the English UI) and in `selected[]`.
- **Reviews run in parallel across sessions and queue within a session.** Reviews from different sessions show independently without waiting for each other; new reviews from the same session wait in a queue (queue limit 10 by default, adjustable in Settings). The panel flags queued reviews and reviews waiting in other sessions: click "Go to review" to jump to one, or dismiss another session's notice.
- **Progress and drafts.** The top of the panel shows answered / total and a progress bar; drafts are saved per review and restored after switching reviews or sessions, or reloading the page (the tab keeps the most recent max(20, same-session queue limit + 1) drafts, so raising the queue limit raises the draft budget too; with browser storage disabled drafts last only for the current page session).
- **Write the prose first.** A new `batch_review` call requires visible prose in the assistant message that issues it, before its first tool-call block; without it no review is created (`PROSE_REQUIRED`). Resuming with a `review_id` is not affected.
- **Several reviews in one call.** `reviews: [{ title, items }, ...]` starts several reviews at once, returns each `review_id` and queue position immediately, and each is resumed on its own. Requires a live panel; cannot be combined with `items`, `review_id` or `persist` (pass `persist` when resuming an individual review).
- **Drag the panel's top edge to resize it, or collapse it from the top-right toggle**, so a long review does not have to be scrolled row by row and the panel can be tucked away when not needed.
- **Bundled skill.** One install also installs the `batch-review-table` skill (decision-channel routing plus the HTML fallback).

## Settings

Settings → left-nav Batch review has four basic settings:

| Setting | Default | Range | What it does |
|---|---|---|---|
| Panel threshold | 1 | 1–100 | Item count from which the panel takes over; the default 1 means everything uses the panel — set it to 2+ to send small batches to DSH's own question card |
| Same-session queue limit | 10 | 0–100 | How many further reviews from the same session may wait behind the one on screen; a full queue is rejected directly (no fallback to the native question card) |
| Item cap | 100 | 1–500 | Most items in one review; above that the call is rejected with a split-the-batch message and nothing renders |
| Timeout (minutes) | 15 min | 0–1440 min | Base budget for one review to stay on the panel, counted from creation (time spent queued also consumes this budget); **0 = no limit** (the review never times out and can be resumed indefinitely). Otherwise the effective wait is the larger of this base and one minute per item (about 100 min at the default cap of 100 items), with no separate hard cap. A timeout comes back as cancelled (never a pass). **A slice is not the total wait**: one tool call waits 110 s by default (Settings → Advanced → "Wait slice per call"), then returns `pending: true` + `review_id`; call again to resume, and `wait_ms` can only raise it inside that ceiling. The plugin cannot read the host's `run_code` budget: a slice above the program budget is never reached because the program is aborted first, so raise `ptc-runtime` `timeoutMs` / `maxTimeoutMs` before raising the slice |

Under **Advanced** there are also `waitSliceMs` (per-call wait slice, 110000 ms by default), `virtualThreshold`, `maxBodyBytes`, `allowExternalPersist` and `injectRoutingRule` (whether the routing rule is injected into the system prompt). These **rarely need changing**; check the effect before you touch them — a `waitSliceMs` above the host `run_code` budget never takes effect because the program is aborted first.

## Install

**Requirements**: DeepSeek Harness `>=0.2.1-rc.3 <0.2.2 || >=0.2.2-rc.1 <=0.2.2 || >=0.2.3-alpha.1 <0.2.4 || >=0.3.0-alpha.1 <=0.3.0 || >=0.4.0-alpha.1 <0.5.0-0`, Node.js `>=20`. No runtime dependencies, no build step — plain ESM.

> Note: `engines.dsh` accepts the DSH `0.2.3-alpha.1`–`0.2.3-alpha.3` previews, but those three **have not been tested** (only `0.2.3-alpha.4` was verified on that prerelease line).

> Note: on the DSH 0.4 line, plugin loading, the panel endpoints and client bundle loading were tested on `0.4.0-alpha.2`, and the "Batch review" settings entry was confirmed in the native Plugins page on `0.4.0-rc.1`. Other 0.4.x versions are inside `engines.dsh` but have **not been tested individually**.

```sh
# the current release (recommended for reproducibility; the tag points at the shipped commit)
dsh plugin --profile <profile> add github:palx666/dsh-batch-review#v1.2.1

# or the pinned tarball
dsh plugin --profile <profile> add https://github.com/palx666/dsh-batch-review/archive/refs/tags/v1.2.1.tar.gz
```

> `main` may lag behind the tags (the release flow commits first, then tags); installing `github:palx666/dsh-batch-review` without a ref gets whatever `main` currently is, not necessarily the latest release. If the marketplace entry uses a tarball, the Release asset is authoritative.

Restart DSH (`dsh web` / the desktop app) so the plugin loads. To verify, check that the agent's tool list contains `batch_review`.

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

A relative `persist` path resolves against the **Agent workspace** (falling back to the process cwd when DSH exposes none); writes are confined to the workspace / process cwd subtree unless `allowExternalPersist` is enabled in Settings.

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

- The panel groups **consecutive** items by `group` (falling back to `header`); every group heading carries a Clear button, and a group of confirm items also gets the All pass / All fail / All pending batch buttons (only the verdict types the group actually offers — bool/choice/scale groups show none of these). A 100-item batch is workable when the agent sorts it into groups first; a flat 100-item list is not.
- **From 50 items up** the panel shows a hint pointing at the Excel sheet. `build_review.py --format xlsx` writes a sheet whose status column already has a dropdown (通过 / 不通过 / 待定 / 跳过), which suits dozens to a thousand rows — clicking through the HTML page a thousand times is not viable, while Excel takes a dropdown plus a drag-fill.
- xlsx needs `openpyxl`; without it the script says so and **falls back to csv** automatically (fillable, just no dropdown).
- Item `group` is optional and free-form; the agent decides the split.

## Languages

English and Chinese are both supported, defaulting to the GUI language and switching without a reload. The skill ships `SKILL.md` (Chinese) and `SKILL.en.md` (English).

## Known limitations

- **The review panel only works on the chat page.** It sits above the input box and is only there while you have the chat page open. If you switch to another page, the DSH client has not finished loading, or DSH is not serving a web interface, the review switches to DSH's own question card instead of waiting forever.
- **DSH's own question card cannot be resumed.** It waits for a while, and if you have not finished answering by then, the question is dropped in DSH's default mode (a mode that keeps it open lets you answer later). The review panel can be picked up again once you have answered — which is why everything now defaults to the panel.
- **Results are not saved by default.** To keep them, the save location has to be given when the review is started — just tell the AI where to put it — and you get back the full path it wrote. Without that, a session that ends part-way means the batch has to be asked again. By default the file can only go inside the AI's working directory or the DSH process's current directory; to save elsewhere, turn on "Allow persist outside the working directory" in Settings.
- **Sub-tasks cannot start a review.** A subagent calling `batch_review` is refused (`DELEGATED_CALLER`); if a sub-task needs your answer, have it bring the question back to the main conversation, where the main agent can ask.

## Security boundaries

- **The session id is UI isolation, not user authentication.** A review is shown only to the session that asked for it, but it is not a cross-user permission control: another session or page of the same DSH user can still reach the local routes' responses.
- **Loopback only.** The panel is reachable only from this machine (`127.0.0.1` / `::1`). Putting the GUI behind a reverse proxy or tunnel does not make it reachable.
- **DSH admission first.** On DSH builds that provide the shared admission check, a request without a signed-in browser session is refused (401 / 403). An older DSH has no such layer, so only the plugin's own loopback / Host / origin checks apply.
- **This is not cross-user isolation.** Another process on this machine that can obtain your browser session (cookie) can still call the panel's endpoints. For remote reviews, use a separate scheme with network authentication rather than relying on the Host header.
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
dsh plugin --profile <profile> add github:palx666/dsh-batch-review#v1.2.1

# uninstall
dsh plugin --profile <profile> remove dsh-batch-review
```

Uninstalling leaves `$DSH_HOME/dsh-batch-review.config.json` in place and never removes results you wrote with `persist`. To reset the settings, press Reset in the Settings section, or delete that file and restart.

## License

MIT — see [LICENSE](LICENSE).

## Built with

Built with [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (dsh): the tool, the panel and the skill are written against DSH's APIs.
