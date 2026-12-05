# Changelog

> This file keeps the English summaries; the detailed per-version history for 1.0.0–1.0.2 lives in [CHANGELOG.md](CHANGELOG.md).

## 1.1.2 — 2026-12-04

### Added

- Collapse / expand the panel from its top-right toggle; the title, progress bar and "filled x/N" stay, and the list keeps its scroll position.
- Drag the panel's top edge to resize its height (220 px to 90% of the viewport).

### Fixed: HTTP authorisation and session isolation

- Routes only accept a loopback peer (127/8, `::1`, IPv4-mapped 127/8) and normalise the Host the same way; `allowNonLoopback` is gone, and a leftover key in the config file is ignored with a startup warning.
- `submit` / `cancel` require the live review id and the session id; polling only shows a review that belongs to the caller's session.
- `GET /state?probe=token` returns the token alone (no pending review); `/health` no longer exposes the pending id; token comparison is constant-time.

### Fixed: persistence boundary

- `persist` writes a temporary file next to the target and replaces it atomically: a hard link's other end is no longer overwritten and the last-component race is gone; the parent-directory race is documented as best-effort.
- Windows reserved device names (`NUL`, `COM1`, ...) and NTFS alternate data streams (`name:stream`) are refused; a post-write check requires a non-empty regular file, so a device "write" is never reported as saved.
- Legal names such as `..notes` and local admin-share UNC spellings are no longer refused as escapes.

### Fixed: HTML fallback

- A failed token sidecar write fails the build (no page that can only 403); build and collector share one path rule (`--out` directory, then `REVIEW_OUT`, then the temp directory) with a compatibility mirror to the old temp location.
- The page probes with a challenge-response (nonce + SHA-256 proof) and never sends the token to a port holder; `/health` cannot mimic the live channel without the proof.
- Preflight only echoes allowed origins; `Access-Control-Allow-Origin: *` and the Private-Network header are gone.
- Fallback files use random names and atomic replacement; CSV/XLSX formula neutralisation decides on the whitespace-stripped text but keeps the original (leading CR/LF excepted, to avoid multi-line cells).

### Fixed: review contract and CI

- build and collector share the field limits and reject unknown types, duplicate ids and over-long titles/answers; `MAX_BODY` is raised to 40 MB so a legal maximum-size submission is not a 413.
- The rebuilt report keeps the sequential-mode jump warning (range sorted by id); `blocked_by` must reference an item present in the submission (non-ascending ids are allowed, cycles are rejected), and `assumed_pass` only applies to confirm.
- CI pins the test count per OS (Windows 167 / Linux 164) and requires `pass + skipped == tests`, `fail 0` and `cancelled 0`.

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
