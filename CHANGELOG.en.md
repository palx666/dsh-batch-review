# Changelog

> This file keeps the English summaries; the detailed per-version history for 1.0.0–1.0.2 lives in [CHANGELOG.md](CHANGELOG.md).

## 1.1.3 — 2026-12-08

### Fixed

- Fixed a hole on DSH 0.2.2: other programs on the same machine, running under the same account, could read review contents and even submit verdicts without signing in. The panel's web routes now check the sign-in state and refuse requests that are not signed in.

### Changed

- DSH 0.2.3 is supported; the panel and the routes were tested on 0.2.3-alpha.4.

### Other

- The README was rewritten along the way.

## 1.1.2 — 2026-12-04

### Added

- Collapse / expand the panel from its top-right toggle.
- Drag the panel's top edge to resize its height.

### Fixed

- Fixed a vulnerability that let the panel be called remotely.
- Review results are saved more reliably; a failed write no longer damages an existing file.
- Web fallback now uses a safer verification method.
- Submissions are now checked against the review and session they belong to, avoiding cross-talk.
- The automated test suite covers Windows and Linux on Node 20/22/24.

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
