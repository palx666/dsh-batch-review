# Changelog

> This file keeps the English summaries; the detailed per-version history for 1.0.0–1.0.2 lives in [CHANGELOG.md](CHANGELOG.md).

## 1.1.2 — 2026-12-04

### Added

- The review panel can be collapsed and expanded from its top-right toggle; the header, progress bar and filled count stay visible, the list and footer are hidden without being unmounted (scroll position survives), and a new review starts expanded.
- The panel height is draggable from the grip on its top edge (revealed on hover); dragging up grows it and down shrinks it, clamped to 220px–90% of the viewport. The grip is hidden while collapsed, and the adjusted height returns when expanded.

### Fixed (pre-release third-party audit, P1)

- **Test baseline**: 9 waiting tests were cancelled on Node 20/22 because the sliced wait timer is unref'd; the tests now hold their own referenced timer. Node 22 cancelled went from 9 to 0, and CI covers Node 20/22/24 on Linux and Windows.
- **Install entry point**: the README commands now default to the shipped tag `v1.1.2`, and the `main`-vs-tag difference is spelled out.
- **Host version range**: `engines.dsh` gained a `>=0.2.2-rc.1 <=0.2.2` branch, with a SemVer matrix test for every host version the README claims.
- **HTTP authorization**: every panel route checks the TCP peer is loopback (`127.0.0.1` / `::1` / IPv4-mapped) before the Host and Origin checks; `/config` requires the panel token on both GET and POST; `submit`/`cancel` verify the session when one is sent. A web server bound to a network card needs `allowNonLoopback` (off by default).
- **persist escape**: allowed roots and the target are realpath'd before writing, so a Windows junction or symlink can no longer redirect the write outside the workspace; a target that is already a symlink is refused (`PERSIST_SYMLINK`).
- **HTML fallback**: the page embeds a one-shot token that `collect_server.py` verifies; the server rebuilds `report_text` and `summary` from a strict items whitelist instead of trusting the page.

### Fixed (audit P2)

- The total-wait copy now says “base 15 min + 6 s per item, capped at 45 min; a larger configured base is respected” (README, config comment, i18n).
- The HTML bool is a yes/no control: unselecting writes `null`, and `false` is reachable; independent-mode “pass all” also sets `assumed_pass`.
- Collector results are written with `mkstemp` + `os.replace`; connections have a read timeout, so a half body gets 408 and cannot starve `/health`.
- CSV/XLSX export neutralises formula injection on cells starting with `= + - @`.
- Unloading the plugin calls `dispose()`, cancelling the live review and clearing its timer and the recent-answer cache.
- CI gained a Windows matrix, exact test-count assertions and Python collector behaviour tests; `npm pack` now ships `CHANGELOG.en.md` and `examples/items.json`.
- Contract unification: `wait_ms` is documented as 1000–300000; the multi-select exclusive label set includes a bare “无” (whole-label match); a choice option's `v` is no longer shown as a note.
## 1.1.1 — 2026-11-29

### Fixed

- Fixed a loop-waiting problem where the agent could, in some cases, end the panel before the total limit and wrongly resend the review.

### Changed

- Strengthened the "write the prose before calling `batch_review`" rule: it now lives in the system prompt, the tool description and the skill's hard rules.
- Total wait now grows with the item count on top of the default.

## 1.1.0 — 2026-11-14

> Only 1.1.0 is published remotely (there is no 1.0.3–1.0.9 release). This version summarizes every change since 1.0.1; older entries stay in [CHANGELOG.md](CHANGELOG.md) as detailed records.

### Fixed

- Fixed the panel being cut off by the default wait rule in PTC mode.
- Fixed duplicated numbering and scrambled order when the caller numbers the options itself.
- Fixed silent panel degradation truncating multi-item reviews.
- Fixed relative `persist` paths landing in the profile directory.

### Changed

- Reworked multi-select handling.
- A single item now uses the review panel by default too (it adds a note field and cannot be cut off); the native card is only a fallback when the panel is offline or the user raises the threshold.

### Known

- `batch_review` does not support plan-review / approval intents yet.
