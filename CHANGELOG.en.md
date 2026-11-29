# Changelog

## Unreleased

### Changed

- Write the prose before calling `batch_review`: the system prompt, the tool description and the skill's hard rules now say so, so a review no longer arrives as a bare panel on a blank turn.
- Short-budget fallback: when the surrounding budget cannot be raised (a fixed 2-minute step), pass `wait_ms` to collect a slice and resume with `review_id` instead of waiting it out.
- When another review holds the panel, the first native card question now says so ("finish that one first"), instead of only the returned report mentioning it.
- Total wait now grows with the list: the configured base (15 min by default) plus 6 s per item, capped at 45 min unless the owner configured more; the 90 s per-call slice is unchanged.
- Resending the same review no longer counts as BUSY: `begin()` recognises the same title + items + session and reuses the live review instead of flipping to the native card; a genuinely different review still degrades as before.
- The resume protocol is spelled out in the skill, the tool description and the pending report: on `pending: true` keep the `review_id` and resume with that same id, and say plainly that resending the same items is not a resume (same-review reuse stays a safety net).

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
