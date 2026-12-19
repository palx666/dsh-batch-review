/**
 * `batch_review` — mapping, folding and reporting helpers.
 *
 * The tool hands the agent's items to `ctx.userQuestions.ask()`, which renders the
 * host's own question cards. This module owns the pure parts so they can be tested
 * without a running host: item validation, `AskUserQuestionItem` mapping, answer
 * folding, and the model-facing report.
 */

import { randomBytes } from 'node:crypto';
import { lstat, mkdir, open, realpath, rename, stat, unlink } from 'node:fs/promises';
import path from 'node:path';

import {
  DEFAULT_LANG,
  boolOptions,
  confirmOptions,
  i18nError,
  localizeError,
  matchLang,
  tr,
} from './i18n.js';

const ITEM_TYPES = new Set(['confirm', 'choice', 'bool', 'text', 'scale']);
const HEADER_MAX_CHARS = 24;
/**
 * A scale item turns its [min, max] range into one option per integer. Without
 * a cap, `{ min: 0, max: 100000 }` asked the host to render 100k buttons.
 */
const MAX_SCALE_OPTIONS = 100;
/**
 * How long a panel that polled earlier (but not within the presence window) gets
 * to pick a review up before the native card takes over. Covers a background tab
 * whose timers are throttled and a page that was just reloaded; short enough that
 * an actually-unreachable panel does not stall the call for the full timeout.
 */
const PANEL_PICKUP_MS = 20000;
/**
 * One wait slice for a live panel review.
 *
 * A `run_code` call gets two minutes of execution budget by default, and that
 * budget includes time waiting for nested tools such as this one. Waiting the
 * whole 15-minute review in a single call therefore died at the host deadline
 * and threw away a half-filled panel. Instead each call waits at most one slice,
 * returns `{pending: true, review_id}`, and the caller resumes with the same
 * review id.
 *
 * The host budget cannot be read from a plugin (`ToolRunContext` carries no
 * deadline), so the slice is a configured value: `waitSliceMs`, 110 s out of
 * the box (the stock 120 s budget minus 10 s to finish). `wait_ms` lets a
 * caller shrink it further or (inside the review total) raise it.
 */
const WAIT_SLICE_MS = 110 * 1000;
const WAIT_SLICE_MIN_MS = 1000;
const WAIT_SLICE_MAX_MS = 300 * 1000;
/**
 * How much extra total wait a live review gets per item.
 *
 * The wait slice above bounds one tool call; this bounds the review itself. A
 * large list takes longer to answer by hand, so the review should stay on the
 * panel that long instead of expiring mid-fill: the review waits for the larger
 * of the configured base and one minute per item. There is no separate hard cap
 * — the configured base is already the ceiling its owner chose — and 0 means no
 * limit at all.
 */
const PER_ITEM_WAIT_MS = 60 * 1000;

/** Stable string id for an item; falls back to its 1-based position. */
export function idOf(item, index) {
  if (item && item.id !== undefined && item.id !== null) return String(item.id);
  return String(index + 1);
}

/** Human-readable title used both on the card and in the report. */
export function titleOf(item, id, lang = DEFAULT_LANG) {
  return item.label || item.boolLabel || item.op ||
    // A resumed review hands back the panel's own AskUserQuestion-shaped items,
    // which carry the title in `question`; without this the report fell back to
    // "第 N 条" and lost every original title.
    (typeof item.question === 'string' && item.question !== '' ? item.question : '') ||
    tr(lang, 'title.fallback', { id });
}

/**
 * The item's type. An explicit `type` wins; otherwise a non-empty `options`
 * array means `choice`. Sending options without a type is the natural way to
 * read the call — the host's own `batch_review` infers choice the same way, and
 * defaulting to `confirm` would render yes/no buttons over the caller's options.
 */
function typeOf(item) {
  if (ITEM_TYPES.has(item.type)) return item.type;
  if (Array.isArray(item.options) && item.options.length > 0) return 'choice';
  return 'confirm';
}

/** Top strip of the card. Kept short: a long id must not crowd it out. */
function headerOf(item, id) {
  const raw = typeof item.header === 'string' && item.header.trim() ? item.header.trim() : '#' + id;
  return raw.length > HEADER_MAX_CHARS ? raw.slice(0, HEADER_MAX_CHARS - 1) + '…' : raw;
}

function choiceOf(option) {
  if (option === null || typeof option !== 'object' || Array.isArray(option)) {
    // A bare string (or a null hole) is tolerated: the card shows it as a label
    // instead of crashing while reading `option.t`.
    return { label: option === undefined || option === null ? '' : String(option) };
  }
  const label = String(option.t || option.label || option.v || '');
  // `d` is the optional human-readable option note. `v` is only the stored value:
  // showing it as a note would put the caller's own letters at the end of the row,
  // next to the panel's A./B./C. numbering, and read as a second, contradictory
  // number. The label still falls back to `v` when neither `t` nor `label` is given.
  const note = typeof option.d === 'string' && option.d.trim() !== '' ? option.d.trim() : '';
  // A mutually exclusive option such as "都不做"/"none": picking it must clear
  // every other option, and picking another option must clear it. The panel
  // treats a label reading 都不做/无/none as exclusive even without the flag.
  const exclusive = option.exclusive === true || option.none === true;
  const out = exclusive ? { label, exclusive: true } : { label };
  if (note !== '') out.description = note;
  return out;
}

/**
 * Ids arrive as strings or numbers; anything else stringifies into a value that
 * silently collides (``[object Object]``) or that the answer cannot reference.
 */
function assertUsableId(item, index) {
  const raw = item.id;
  if (raw === undefined || raw === null) return;
  if (typeof raw === 'string') {
    if (raw.trim() === '') throw i18nError('err.idEmpty', { index });
    return;
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) throw i18nError('err.idType', { index, value: String(raw) });
    return;
  }
  throw i18nError('err.idKind', {
    index,
    kind: Object.prototype.toString.call(raw),
  });
}

/** One error for both validation layers (normalizeItems and toQuestion). */
function scaleTooLarge(index, count) {
  const error = i18nError('err.scaleTooLarge', { index, count, max: MAX_SCALE_OPTIONS });
  error.code = 'BAD_SCALE';
  return error;
}

/**
 * The item's explanation line. `expect` (confirm) and `boolDesc` (bool) are the
 * specific spellings, `detail` is the general fallback; everything is optional.
 */
export function detailOf(item) {
  const detail = item.expect || item.boolDesc || item.detail;
  return typeof detail === 'string' && detail !== '' ? detail : '';
}

/**
 * Map one item onto the host's `AskUserQuestionItem`.
 *
 * `options` is omitted for `text` items so the card offers only the free-text
 * field.
 *
 * The host card renders a `detail` row with `margin: 0 2px 8px` and no colour
 * of its own (it inherits the primary label colour), while the title sits in a
 * 24px-padded header. A separate detail row therefore reads as a line sticking
 * out to the left of the title, in the wrong colour. Until that card is fixed
 * upstream the explanation is folded into the title and no `detail` is sent;
 * the panel renders its own indented, secondary-coloured detail line (see the
 * panel items built in `execute`).
 */
export function toQuestion(item, index, lang = DEFAULT_LANG) {
  const id = idOf(item, index);
  const type = typeOf(item);
  const title = titleOf(item, id, lang);
  const detail = detailOf(item);
  const question = {
    id,
    question: detail === '' ? title : title + ' — ' + detail,
    header: headerOf(item, id),
    // `multi_select` is the spelling the host's ask_user_question uses; accept it
    // too so callers do not have to remember which tool wants which casing.
    multiSelect: item.multiSelect === true || item.multi_select === true,
  };

  if (type === 'confirm') {
    question.options = confirmOptions(lang);
  } else if (type === 'bool') {
    question.options = boolOptions(lang);
  } else if (type === 'scale') {
    const min = Number.isInteger(item.min) ? item.min : 1;
    const max = Number.isInteger(item.max) ? item.max : 5;
    const low = Math.min(min, max);
    const high = Math.max(min, max);
    const count = high - low + 1;
    if (count > MAX_SCALE_OPTIONS) throw scaleTooLarge(index, count);
    question.options = [];
    for (let n = low; n <= high; n += 1) question.options.push({ label: String(n) });
  } else if (type === 'choice') {
    // A null hole or a bare string has no label to show; dropping it keeps the
    // card free of empty buttons without crashing the whole review.
    question.options = (Array.isArray(item.options) ? item.options : [])
      .map(choiceOf)
      .filter((option) => option.label !== '');
  }
  // text: no options key at all — the host then renders a free-text field.

  return question;
}

/**
 * Validate the agent's items once, before anything is rendered.
 *
 * Duplicate ids are rejected instead of silently overwriting each other: the
 * answer comes back keyed by id, so a collision would fold the wrong verdict.
 */
export function normalizeItems(items) {
  if (!Array.isArray(items) || items.length === 0) throw i18nError('err.itemsEmpty');
  const seen = new Set();
  return items.map((item, index) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) {
      throw i18nError('err.itemNotObject', { index });
    }
    assertUsableId(item, index);
    const id = idOf(item, index);
    if (seen.has(id)) throw i18nError('err.duplicateId', { id });
    seen.add(id);
    if (item.type === 'scale') {
      const min = Number.isInteger(item.min) ? item.min : 1;
      const max = Number.isInteger(item.max) ? item.max : 5;
      const count = Math.max(min, max) - Math.min(min, max) + 1;
      if (count > MAX_SCALE_OPTIONS) throw scaleTooLarge(index, count);
    }
    return item;
  });
}

/** Fold the host answer back into one row per item. */
export function buildRows(items, answer, lang = DEFAULT_LANG) {
  const byId = new Map();
  const answers = answer && Array.isArray(answer.answers) ? answer.answers : [];
  for (const given of answers) {
    if (given && given.id !== undefined) byId.set(String(given.id), given);
  }

  return items.map((item, index) => {
    const id = idOf(item, index);
    const given = byId.get(id) || { selected: [], custom: '' };
    const selected = Array.isArray(given.selected)
      ? given.selected.filter((value) => typeof value === 'string')
      : [];
    const note = typeof given.custom === 'string' ? given.custom.trim() : '';
    // A multi-select answer keeps every label in `verdict` (joined) and in the
    // new `selected` array, so single-value consumers still read something sane.
    const verdict = selected.join(tr(lang, 'join.multi'));
    return {
      id,
      title: titleOf(item, id, lang),
      type: typeOf(item),
      verdict,
      selected,
      note,
      filled: verdict !== '' || note !== '',
    };
  });
}

/** Model-facing report. `filled: false` rows are called out, never implied as passed. */
export function buildReport(title, rows, lang = DEFAULT_LANG, banner = '') {
  const filledRows = rows.filter((row) => row.filled);
  const openRows = rows.filter((row) => !row.filled);
  const lines = rows.map((row) => {
    if (!row.filled) return row.id + '. ' + row.title + ' → ' + tr(lang, 'report.unfilled');
    let line = row.id + '. ' + row.title + ' → ' + (row.verdict || tr(lang, 'report.noteOnly'));
    if (row.note) line += ' — ' + row.note;
    return line;
  });

  const out = [];
  out.push(tr(lang, 'report.title', { title: title || '' }));
  if (banner) out.push(banner);
  out.push(openRows.length
    ? tr(lang, 'report.summaryOpen', { total: rows.length, filled: filledRows.length, open: openRows.length })
    : tr(lang, 'report.summary', { total: rows.length, filled: filledRows.length }));
  out.push('');
  out.push(lines.join('\n'));
  if (openRows.length) {
    out.push('');
    out.push(tr(lang, 'report.openList', { ids: openRows.map((row) => row.id).join(tr(lang, 'join.multi')) }));
  }
  return out.join('\n');
}

/**
 * Banner explaining why a multi-item review was answered on the paged native
 * card. The card shows one question per page, so a large review is easy to
 * submit half-answered.
 *
 * @param {'panel-unmounted'|'panel-unreachable'|'panel-busy'} reason
 */
export function degradedBanner(lang, reason, total) {
  if (reason === 'panel-unreachable') {
    return tr(lang, 'report.degradedUnreachable', { total, seconds: Math.round(PANEL_PICKUP_MS / 1000) });
  }
  if (reason === 'panel-busy') return tr(lang, 'report.degradedBusy', { total });
  return tr(lang, 'report.degradedUnmounted', { total });
}

/** Report used when the ask never produced an answer (abort or session end). */
export function cancelledReport(title, reason, lang = DEFAULT_LANG) {
  return [
    tr(lang, 'report.title', { title: title || '' }),
    '',
    tr(lang, 'report.cancelled', { reason }),
    tr(lang, 'report.cancelledRetry'),
  ].join('\n');
}

/**
 * Report used when the wait slice expired but the review is still live.
 *
 * This is the message that teaches the caller the resume protocol, so it must
 * say four things unambiguously: the review is NOT finished, the answers so
 * far are NOT lost, the caller must keep `review_id` and carry it on the next
 * call instead of items, and resending the same items is not a resume.
 */
export function pendingReport(title, reviewId, total, lang = DEFAULT_LANG, seconds = WAIT_SLICE_MS / 1000, clamp = null, queue = null) {
  const waitingInQueue = queue !== null && queue !== undefined && queue.queued === true;
  const lines = [
    tr(lang, 'report.title', { title: title || '' }),
    '',
    // The self-check is the FIRST line after the title on purpose: a model that
    // skims the start of the receipt must still see "is this duplicate/wrong?"
    // before the queue status details.
    waitingInQueue
      ? tr(lang, 'report.queuedCheck', { review_id: reviewId, ahead: queue.ahead })
      : tr(lang, 'report.pendingWait', { total, seconds }),
    waitingInQueue
      ? tr(lang, 'report.queuedWait', { total, seconds })
      : tr(lang, 'report.pendingResume', { review_id: reviewId }),
    tr(lang, 'report.pendingBudget'),
  ];
  // A request above the review ceiling is cut, not ignored: say which numbers
  // were asked for and which were actually used.
  if (clamp !== null && clamp !== undefined && clamp.clamped === true) {
    lines.push(tr(lang, 'report.pendingClamped', {
      requested: Math.round(Number(clamp.requestedMs) / 1000),
      // clampSlice() names the chosen wait `ms`; callers that know the time
      // actually served may pass `actualMs`. Accept both so this never prints NaN.
      max: Math.round(Number(clamp.actualMs ?? clamp.ms) / 1000),
      // The wait actually served can be shorter than the ceiling (an abort
      // ended this call early); report that time, not the ceiling again.
      actual: seconds,
    }));
  }
  return lines.join('\n');
}

/**
 * Report for the reviews-array entry: one call submitted several different
 * reviews at once. Each line carries that review's own review_id and queue
 * position; the caller resumes each review separately.
 *
 * @param {string} title optional overall title for the batch
 * @param {{review_id:string,title:string,total:number,queued:boolean,queue_ahead:number}[]} reviews
 * @param {string} [lang]
 */
export function batchPendingReport(title, reviews, lang = DEFAULT_LANG) {
  const lines = [
    tr(lang, 'report.batchTitle', {
      title: title || tr(lang, 'report.batchDefaultTitle'),
      count: reviews.length,
    }),
    '',
  ];
  reviews.forEach((entry, index) => {
    const state = entry.queued === true
      ? tr(lang, 'report.batchQueued', { ahead: entry.queue_ahead })
      : tr(lang, 'report.batchActive');
    lines.push(tr(lang, 'report.batchLine', {
      index: index + 1,
      title: entry.title || tr(lang, 'title.fallback', { id: entry.review_id }),
      state,
      total: entry.total,
      review_id: entry.review_id,
    }));
  });
  lines.push('');
  lines.push(tr(lang, 'report.batchResume'));
  return lines.join('\n');
}
/**
 * Total wait handed to the panel for a live review: the configured base (15 min
 * by default) or one minute per item, whichever is larger. 0 means no limit.
 */
export function liveWaitMs(panel, itemCount) {
  // Only a finite numeric setting counts. Coercing strings or booleans would
  // turn '' or false into the explicit 0 = unlimited setting.
  const rawTimeout = panel?.timeoutMs;
  const configured = typeof rawTimeout === 'number' && Number.isFinite(rawTimeout) ? rawTimeout : NaN;
  // 0 = no limit: the review stays resumable until it is submitted or cancelled.
  if (Number.isFinite(configured) && configured === 0) return Infinity;
  const base = Number.isFinite(configured) && configured > 0 ? configured : 15 * 60 * 1000;
  const wanted = Math.max(0, Number(itemCount) || 0) * PER_ITEM_WAIT_MS;
  return Math.max(base, wanted);
}

/**
 * Clamp a caller-supplied wait slice.
 *
 * The default slice is the configured `waitSliceMs` (110 s out of the box), which
 * keeps one tool call short inside the stock host budget; a direct call (no
 * run_code budget) may legitimately wait out the whole review. The caller
 * therefore decides explicitly through `wait_ms`; `maxMs` is the review's own
 * ceiling (its total wait), so a direct call can pass it and a `run_code` caller
 * can still keep the slice inside its budget.
 */
export function sliceOf(args, maxMs = WAIT_SLICE_MAX_MS, defaultMs = WAIT_SLICE_MS) {
  return clampSlice(args, maxMs, defaultMs).ms;
}

/**
 * Same clamp as `sliceOf`, plus what was asked so the pending report can say
 * "you asked for 600 s, the review allows 300 s, this call waited 300 s"
 * instead of silently cutting the request.
 *
 * @returns {{ms: number, requestedMs: number|null, clamped: boolean}}
 */
export function clampSlice(args, maxMs = WAIT_SLICE_MAX_MS, defaultMs = WAIT_SLICE_MS) {
  // Infinity is the documented "no limit" ceiling; anything invalid falls back
  // to the old 5-minute slice.
  const ceiling = maxMs === Infinity
    ? Infinity
    : (Number.isFinite(maxMs) && maxMs >= WAIT_SLICE_MIN_MS ? Math.floor(maxMs) : WAIT_SLICE_MAX_MS);
  const raw = args === null || args === undefined ? undefined : args.wait_ms;
  if (raw === undefined || raw === null) {
    // The configured default is a slice as well: it must obey the same
    // effective ceiling as an explicit wait_ms request.
    const fallback = Number.isFinite(defaultMs) && defaultMs > 0
      ? Math.floor(defaultMs)
      : WAIT_SLICE_MS;
    const ms = Math.min(Math.max(fallback, WAIT_SLICE_MIN_MS), ceiling);
    const clamped = ms < fallback;
    return { ms, requestedMs: clamped ? fallback : null, clamped };
  }
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw i18nError('err.badWaitMs');
  const requestedMs = Math.floor(value);
  const ms = Math.min(Math.max(requestedMs, WAIT_SLICE_MIN_MS), ceiling);
  return { ms, requestedMs, clamped: requestedMs > ms };
}

/**
 * Wait at most `ms` for the review promise.
 *
 * Returns `{done: true, answer}` / `{done: true, error}` when the review
 * settled, and `{time: true}` when the slice ran out first (also
 * `{time: true, aborted: true}` when the host aborted the caller first — e.g. a
 * sandbox-mode switch disposes the PTC environment). The review itself stays
 * alive in the panel either way; the abort only ends THIS wait so the waiter
 * leaves `waiters` at once instead of clinging to the review until the slice
 * expires (which used to suppress the submit/skip wake-up: BUG-012).
 *
 * `signal` is optional so direct callers and older tests keep the old shape.
 */
export function waitSlice(promise, ms, signal) {
  const aborted = () => signal !== undefined && signal !== null && signal.aborted === true;
  if (aborted()) return Promise.resolve({ time: true, aborted: true });
  let timer = null;
  let onAbort = null;
  const tick = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ time: true }), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  const races = [
    promise.then(
      (answer) => ({ done: true, answer }),
      (error) => ({ done: true, error }),
    ),
    tick,
  ];
  if (signal !== undefined && signal !== null && typeof signal.addEventListener === 'function') {
    races.push(new Promise((resolve) => {
      onAbort = () => resolve({ time: true, aborted: true });
      signal.addEventListener('abort', onAbort, { once: true });
    }));
  }
  return Promise.race(races).finally(() => {
    if (timer !== null) clearTimeout(timer);
    if (onAbort !== null) signal.removeEventListener('abort', onAbort);
  });
}

/**
 * Await one slice while counting this call as a live waiter. The panel wakes the
 * asking agent on submit only when nobody is waiting, so the count must cover
 * the first wait and every resume alike. `signal` lets an abort end the wait
 * immediately, so the count drops back to zero in the same tick.
 */
export async function waitHeld(review, promise, ms, signal) {
  const counted = review !== null && typeof review === 'object';
  if (counted) review.waiters = (Number(review.waiters) || 0) + 1;
  try {
    return await waitSlice(promise, ms, signal);
  } finally {
    if (counted) review.waiters = Math.max(0, (Number(review.waiters) || 1) - 1);
  }
}

const DESCRIPTION =
  'Ask the user to answer inline in the Web UI and return per-item verdicts plus notes. ' +
  'Before calling it, write the prose that says what you are asking and why — the panel is ' +
  'the answer surface, not the turn: a call with no prose leaves the turn blank. ' +
  'Use it whenever the user\'s judgement is needed — confirming, choosing, approving, ' +
  'reviewing, rating, commenting — on one or more items; a single item uses the panel too. ' +
  'When options can be combined, set ' +
  'multiSelect: true on that item and list each combinable action plus a "none" option; never ' +
  'put a combination such as "A+B" into a single-choice option. Blank items return filled=false; ' +
  'a blank is never an approval. When degraded=true the one-screen panel was unavailable and the ' +
  'review ran on the one-question-per-page native card: check summary.filled === summary.total ' +
  'before drawing conclusions, and split the batch if it is not. ' +
  'For several different reviews in ONE call pass reviews: [{title, items}, ...] (requires a live ' +
  'panel): all are queued FIFO in the same session and the call returns at once with each review_id ' +
  'and queue_ahead; resume each review separately with {review_id}. ' +
  'Different sessions have independent panels; only reviews from the same session queue FIFO. ' +
  'A full same-session queue is refused with error code QUEUE_FULL (no review is created; it does ' +
  'not fall back to the native card): wait for queued reviews to finish or submit fewer at once. ' +
  'A queued review returns at once with {pending: true, queued: true, queue_ahead} (do not resend ' +
  'items): check whether it is a duplicate or mistaken request before continuing, and resume with ' +
  '{review_id} only if it is still wanted. ' +
  'Waiting is sliced: with a live panel one call waits one slice (110 s out of the box; the ' +
  'plugin setting waitSliceMs changes it) and then returns {pending: true, review_id}. The slice ' +
  'is not the review total: wait_ms raises it only up to that total, and a cut request is reported. ' +
  'The review stays on the panel and nothing the user already typed is lost. Keep the review_id ' +
  'where the next call can reach it, then resume with it: call batch_review again with {review_id} ' +
  '(no items) until pending is false — the verdicts arrive on that later call. Do not end the turn ' +
  'while pending: resume every time, do not interleave other tool calls while waiting, and issue ' +
  'the next resume immediately when a run_code budget runs out. Never resend the same items: a ' +
  'resend is not a resume. The host run_code budget cannot be read from a plugin: a slice above ' +
  'the program budget is never reached because the program aborts first, so keep wait_ms under ' +
  'your own budget (e.g. 60000 for a 2-minute step). ' +
  'Subagents cannot call this tool (DELEGATED_CALLER): include any unresolved decision in the child agent\'s final result so the parent agent can ask the user.';

/** True when `target` sits inside `dir`'s subtree. */
function insideDir(target, dir) {
  const relative = path.relative(dir, target);
  // `..notes/out.json` is a legal name *inside* the root, so only the exact
  // `..` segment (or a `..` segment followed by a separator) climbs out. A bare
  // `startsWith('..')` also rejected `..result.json`.
  return (
    relative === '' ||
    (relative !== '..' && !relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
  );
}

/**
 * Rewrite this machine's admin-share UNC spellings into drive form.
 *
 * `\\localhost\C$\dir` and `\\127.0.0.1\C$\dir` address the same
 * directory as `C:\dir`, but realpath keeps the UNC spelling, so a drive-form
 * allowed root and a UNC-spelled target can never be related by
 * `path.relative`: the write was refused even though it lands inside the root.
 * Only local admin shares are rewritten; any other UNC path is left untouched
 * and still has to pass the containment check on its own (no relaxation for
 * remote or unmapped paths). The `\\?\` prefix is stripped when it introduces
 * a drive path or `UNC\...`; other `\\?\` device names are left for
 * `refuseDeviceOrStream` to refuse.
 */
function normalizeLocalUnc(input) {
  if (process.platform !== 'win32') return String(input);
  let value = String(input);
  if (/^\\\\\?\\/.test(value)) {
    const rest = value.slice(4);
    if (/^UNC\\/i.test(rest)) value = '\\\\' + rest.slice(4);
    else if (/^[A-Za-z]:/.test(rest)) value = rest;
  }
  const adminShare = /^\\\\(?:localhost|127\.0\.0\.1)\\([A-Za-z])\$(?=\\|$)/i.exec(value);
  if (adminShare) {
    const tail = value.slice(adminShare[0].length);
    value = adminShare[1].toUpperCase() + ':' + (tail === '' ? '\\' : tail);
  }
  return value;
}

/** A persist refusal carrying the stable error code callers switch on. */
function persistRefusal(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Windows reserves these device names in every directory, with or without an extension. */
const RESERVED_DEVICE_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/**
 * Refuse Windows device targets and NTFS alternate data streams before any
 * filesystem work.
 *
 * `NUL`, `COM1` and friends look like ordinary file names, but Windows
 * redirects them to devices: a write "succeeds" and stores nothing, which the
 * old code reported as a persisted file. `host.txt:hidden` writes an alternate
 * data stream that a plain read of `host.txt` never sees. Neither is a usable
 * review output path.
 */
function refuseDeviceOrStream(target) {
  if (process.platform !== 'win32') return;
  if (/^\\\\[.?]\\/.test(target)) {
    throw persistRefusal(
      'PERSIST_DEVICE_PATH',
      'persist 拒绝写入设备路径：' + target + ' 属于 \\\\.\\ 或 \\\\?\\ 设备命名空间。',
    );
  }
  const afterDrive = /^[A-Za-z]:/.test(target) ? target.slice(2) : target;
  // A ':' left after the drive designator cannot belong to a plain file name
  // on NTFS; it introduces an alternate data stream.
  if (afterDrive.split(/[\\/]+/).some((segment) => segment.includes(':'))) {
    throw persistRefusal(
      'PERSIST_ADS',
      'persist 拒绝写入 NTFS 备用数据流（ADS）：' + target + ' 在盘符之后仍含 ":"；' +
        'ADS 内容不会出现在普通文件读取里，请改用普通文件路径。',
    );
  }
  const base = path.basename(target).replace(/[. ]+$/, '');
  // Windows treats everything before the *first* dot as the device name, so
  // `NUL.tar.gz` is still NUL (path.parse would only strip `.gz`).
  const stem = base.split('.')[0];
  if (RESERVED_DEVICE_NAME.test(stem)) {
    throw persistRefusal(
      'PERSIST_DEVICE_PATH',
      'persist 拒绝写入 Windows 保留设备名：' + target + '（' + stem +
        ' 会被系统重定向到设备，写不进普通文件）。',
    );
  }
}

/**
 * Confirm that a completed persist really produced a non-empty regular file.
 *
 * Device redirection is why this exists: a write can return success while
 * nothing was stored, so success is reported only after `stat` proves a
 * regular file with bytes at the target.
 */
export async function verifyPersistedFile(target) {
  const info = await stat(target);
  if (!info.isFile() || info.size === 0) {
    throw persistRefusal(
      'PERSIST_VERIFY_FAILED',
      'persist 写入校验失败：' + target + ' 不是非空普通文件（可能是设备或空文件），未报告成功。',
    );
  }
  return info;
}

/**
 * Resolve `p` through its real (link-free) form.
 *
 * The path itself may not exist yet — persist creates the tail — so the
 * deepest existing ancestor is realpath'd and the missing tail is appended
 * unchanged. Appended segments cannot contain `..`: `path.resolve` already
 * normalised the caller's input, so appending them cannot move the path back
 * out of the ancestor's subtree.
 */
async function realOrNearest(p) {
  // Roots may themselves be given in admin-share UNC form; normalise so the
  // realpath result and a drive-form target can be compared by path.relative.
  let current = path.resolve(normalizeLocalUnc(p));
  const tail = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return tail.length === 0 ? real : path.join(real, ...tail.reverse());
    } catch (error) {
      if (!error || (error.code !== 'ENOENT' && error.code !== 'ENOTDIR')) throw error;
      const parent = path.dirname(current);
      // Walked to a nonexistent root: nothing to resolve against. Keep the
      // resolved form rather than turning every write into an error.
      if (parent === current) return path.resolve(normalizeLocalUnc(p));
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/** A persist refusal: the path resolves outside the allowed roots. */
function outsidePersistError(target, baseDir) {
  const error = new Error(
    'persist 路径越界：' + target + ' 不在 agent 工作区（' + baseDir + '）或进程 cwd（' +
      process.cwd() + '）子树内。默认只允许写这两处；确需写到别处，请在配置里设 ' +
      'allowExternalPersist: true。',
  );
  error.code = 'PERSIST_OUTSIDE_CWD';
  return error;
}

/**
 * Write the answer payload.
 *
 * `persist` is a model-supplied path, so by default only the agent workspace and
 * the process cwd subtrees are writable: one tool call must not be able to drop
 * files anywhere on the disk. `allowExternalPersist` (plugin config, default
 * false) is the owner's explicit opt-out; a refused path is reported as
 * `persist_error` and the review itself is still returned.
 *
 * The checks are done on real paths, not on the strings: a junction/symlink
 * inside an allowed root (Windows junctions report `isSymbolicLink() === true`)
 * would otherwise pass `path.relative` and then redirect the write outside.
 * Concretely: both allowed roots are realpath'd, the target is resolved through
 * its deepest existing ancestor, the enclosing directory is re-realpath'd after
 * `mkdir`, and a target that already exists as a symbolic link is refused
 * outright. Local admin-share UNC spellings are mapped to drive form first, so
 * `\\localhost\C$\...` and `C:\...` are compared as the same path.
 *
 * The last component is never written in place: the payload goes to a fresh
 * temporary file in the target directory, is flushed, and then replaces the
 * target with a bare `rename`. Truncating an existing file would follow a
 * hard link and rewrite the *other* directory entry's bytes — even one outside
 * the allowed roots — and the check-then-write window could swap the file
 * between `lstat` and the rename. The rename swaps the directory entry itself,
 * so a hard link's other end keeps its content, and a partial write never
 * reaches the target. Windows device names and NTFS streams are refused before
 * any filesystem work, and the final `stat` check means success is only
 * reported for a non-empty regular file.
 *
 * Boundary (best effort, not promised as sealed): an ancestor directory can
 * still be swapped for a junction between the `realpath(parent)` check and the
 * `open`/`rename` below. Closing that race needs handle-relative operations
 * (`CreateFile` with `FILE_FLAG_OPEN_REPARSE_POINT`), which `node:fs` does not
 * expose; re-realpath'ing the parent narrows the window but does not eliminate
 * it.
 *
 * Tradeoff under `allowExternalPersist: true`: path confinement is skipped by
 * the owner's choice, so a symlinked *ancestor* is followed as usual (that is
 * the point of the opt-out); the final component is still lstat-checked and a
 * symlink target is refused, so the write can never land on the link's target
 * through the last segment.
 */
export async function persistResult(filePath, payload, options = {}) {
  // Relative paths are the caller's, so resolve them against the caller's
  // workspace when the host exposes it; the process cwd is the profile directory
  // and silently swallowed reviews written as "docs/records/x.json" into it.
  const baseDir = typeof options.baseDir === 'string' && options.baseDir !== ''
    ? options.baseDir
    : process.cwd();
  // Admin-share UNC spellings are normalised before any comparison; a `\\?\`
  // drive path folds to the plain drive form here too.
  const target = normalizeLocalUnc(path.resolve(baseDir, normalizeLocalUnc(filePath)));
  const allowExternal = options.allowExternal === true;

  // 0. Device names and NTFS streams accept a "write" that is not a plain file
  //    (`\\.\NUL` reports success and stores nothing), so they are refused
  //    before the write; step 6 verifies what the write actually left behind.
  refuseDeviceOrStream(target);

  // 1. The allowed roots, as real paths. A root that does not exist yet is
  //    resolved through its own deepest existing ancestor, so comparing two
  //    not-yet-created paths still uses the same canonical prefix.
  const roots = [];
  for (const root of [baseDir, process.cwd()]) {
    const real = await realOrNearest(root);
    if (!roots.includes(real)) roots.push(real);
  }
  if (!allowExternal) {
    // 2. The target through its deepest existing ancestor: with `base/link` a
    //    junction to `outside`, this is `outside/escaped.json`, not the
    //    `base/link/...` string. The missing tail is already concatenated, so
    //    this single containment check covers both the ancestor and the tail.
    const realTarget = await realOrNearest(target);
    if (!roots.some((root) => insideDir(realTarget, root))) {
      throw outsidePersistError(target, baseDir);
    }
  }

  // 3. Create the parent first, then re-realpath it: if an ancestor was swapped
  //    for a link between the check above and the mkdir, this is where it shows.
  const parent = path.dirname(target);
  await mkdir(parent, { recursive: true });
  if (!allowExternal) {
    const realParent = await realpath(parent);
    if (!roots.some((root) => insideDir(realParent, root))) {
      throw outsidePersistError(target, baseDir);
    }
  }

  // 4. Write a fresh temporary file in the target directory, flush it, then
  //    replace the target by rename. Never truncate the target in place: it may
  //    be a hard link, in which case `writeFile(target)` rewrites the bytes of
  //    the link's other end (possibly outside the allowed roots), and the
  //    lstat-then-write window lets the final component be swapped. A bare
  //    `rename` swaps the directory entry: the other end of a hard link keeps
  //    the old inode and its content. On Windows Node maps rename to MoveFileEx
  //    with MOVEFILE_REPLACE_EXISTING, so the target needs no prior unlink; an
  //    unlink would only add a window where a failed rename has already
  //    destroyed the previous result.
  const content = JSON.stringify(payload, null, 2) + '\n';
  const tmp = path.join(
    parent,
    '.' + path.basename(target).slice(0, 80) + '.' + process.pid + '.' +
      randomBytes(6).toString('hex') + '.tmp',
  );
  try {
    const handle = await open(tmp, 'wx');
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }

    let existing = null;
    try {
      existing = await lstat(target);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') throw error;
    }
    // 5. The final component must be a regular file we may replace. A symlink
    //    or junction is refused instead of followed; a directory is not a file.
    if (existing !== null) {
      if (existing.isSymbolicLink()) {
        throw persistRefusal(
          'PERSIST_SYMLINK',
          'persist 拒绝写入符号链接目标：' + target + ' 已存在且是符号链接（Windows junction ' +
            '也算），不跟随链接写入；请改用真实路径，或先删除该链接。',
        );
      }
      if (!existing.isFile()) {
        throw persistRefusal(
          'PERSIST_TARGET_NOT_FILE',
          'persist 拒绝覆盖非普通文件：' + target + ' 已存在且不是普通文件（目录或其他特殊文件）。',
        );
      }
    }
    await rename(tmp, target);
  } catch (error) {
    // The target is only replaced after the temp file is complete, so a failed
    // write only has to drop the partial temp file and never touches the target.
    await unlink(tmp).catch(() => {});
    throw error;
  }

  // 6. Success means a non-empty regular file is actually there: device
  //    redirection can accept a write and store nothing, so `stat` is the
  //    authority, not the fact that the write call returned.
  await verifyPersistedFile(target);
  return target;
}

/**
 * A28: true when the assistant message that issued the current tool call
 * carried visible text before its tool-call block(s). A reasoning-only or
 * text-after-tool-call message returns false; null means the events cannot
 * answer (no assistant/message with a tool call in the snapshot), in which
 * case caller should not enforce the gate.
 *
 * @param {readonly object[]} events session events in log order
 * @returns {boolean|null}
 */
export function preambleVisibleFromEvents(events) {
  if (!Array.isArray(events)) return null;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event || event.type !== 'assistant/message') continue;
    const content = event.data && event.data.message && event.data.message.content;
    if (!Array.isArray(content)) return null;
    let textBeforeTool = false;
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      const kind = block.type;
      if (kind === 'tool-call' || kind === 'tool_call' || kind === 'toolCall') {
        // Only text before the first tool call streams before the call runs.
        return textBeforeTool;
      }
      if (kind === 'text' && typeof block.text === 'string' && block.text.trim() !== '') {
        textBeforeTool = true;
      }
    }
    // The latest assistant message has no tool call: it is not the message
    // that issued this call, so the gate cannot tell (fail open).
    return null;
  }
  return null;
}

/**
 * Read the tail of the agent's session events, if this host exposes the
 * session store's reader. Any missing method or error means 'unknown' (null),
 * never a refusal: older hosts keep their old behaviour.
 */
async function recentSessionEvents(exec) {
  const session = exec && exec.agent ? exec.agent.session : null;
  if (session === null || typeof session !== 'object') return null;
  try {
    const numericSeq = Number(session.seq);
    const end = Number.isFinite(numericSeq) ? numericSeq : null;
    const from = end === null ? 0 : Math.max(0, end - 500);
    let events = null;
    if (typeof session.readEvents === 'function') {
      events = end === null ? await session.readEvents() : await session.readEvents(from, end);
    } else if (typeof session.snapshotEvents === 'function') {
      events = end === null ? session.snapshotEvents() : session.snapshotEvents(from, end);
    }
    if (events === null || events === undefined) return null;
    return Array.from(events);
  } catch {
    return null;
  }
}

/**
 * A28 gate for a NEW review: refuse to create a panel that shows up before any
 * visible explanation. Returns normally when the host cannot answer.
 */
async function refuseWithoutPreamble(exec, lang) {
  const events = await recentSessionEvents(exec);
  if (events === null) return;
  if (preambleVisibleFromEvents(events) !== false) return;
  const error = localizeError(i18nError('err.proseFirst'), lang);
  error.code = 'PROSE_REQUIRED';
  throw error;
}
/**
 * Build the `batch_review` tool definition against a host context.
 *
 * @param ctx host context carrying `userQuestions`
 * @param {{ panel?: object, panelThreshold?: number, maxItems?: number,
 *   allowExternalPersist?: boolean }} [options]
 *   `panel` is the waiting room from `lib/panel.js`; when present and mounted in
 *   the client, reviews with at least `panelThreshold` items use the one-screen
 *   panel instead of the paged native card. This helper defaults to 1 for
 *   `panelThreshold`; `index.js` configures 1 for the plugin itself, so every
 *   review uses the panel unless the user raises the threshold.
 *   `allowExternalPersist` (default false) lifts the cwd-only rule on `persist`.
 */
export function makeBatchReviewTool(ctx, options = {}) {
  const panel = options.panel ?? null;
  // A live object when the plugin wires one, so the Settings tab takes effect
  // without a restart; loose values keep direct-call tests working.
  const config = options.config ?? {
    panelThreshold: options.panelThreshold,
    maxItems: options.maxItems,
    allowExternalPersist: options.allowExternalPersist,
  };
  const numberOf = (key, fallback, min) => {
    const n = Number(config[key]);
    return Number.isFinite(n) && n >= min ? Math.floor(n) : fallback;
  };

  return {
    name: 'batch_review',
    description: DESCRIPTION,
    parameters: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Title shown at the top of the review.',
        },
        lang: {
          type: 'string',
          enum: ['en', 'zh'],
          description:
            'Language for option labels, errors and report text. Defaults to the language ' +
            'the mounted panel last reported, then Chinese. Pass it explicitly when there is ' +
            'no panel (a script) and the report language matters.',
        },
        persist: {
          type: 'string',
          description:
            'Optional path. When set, the result is also written there as UTF-8 JSON so the ' +
            'verdicts survive the session. Relative paths resolve against the agent workspace ' +
            '(falling back to the host process cwd when the host exposes no workspace). By ' +
            'default only paths inside the workspace or that cwd subtree are writable; writing ' +
            'elsewhere needs allowExternalPersist: true in the plugin config. The returned ' +
            'persisted field carries the absolute path actually written; a refused or failed ' +
            'write returns persist_error.',
        },
        review_id: {
          type: 'string',
          description:
            'Resume a live review instead of starting one: pass the review_id a previous call ' +
            'returned with pending:true, and omit items. The call waits another slice and returns ' +
            'the final verdicts once the user submits. A review stays resumable until it is ' +
            'submitted, cancelled, or reaches the panel timeout.',
        },
        wait_ms: {
          type: 'number',
          description:
            "This call's wait slice, in ms. The default comes from the plugin setting " +
            '(waitSliceMs, 110000 out of the box); the effective ceiling is max(300000, review ' +
            'total wait), unbounded when the settings timeout is 0. A direct call can wait the ' +
            'whole review by passing the review total. Inside run_code keep it under the program ' +
            'budget (e.g. 60000 for a 2-minute step); a slice above the budget is never reached ' +
            'because the program aborts first.',
        },
        items: {
          type: 'array',
          description: 'Items to review, in display order. Omit when resuming with review_id.',
          items: {
            type: 'object',
            properties: {
              id: {
                type: ['string', 'number'],
                description: 'Stable id (string or number) used to map the answer back.',
              },
              type: {
                type: 'string',
                enum: ['confirm', 'choice', 'bool', 'text', 'scale'],
                description: 'confirm(通过/不通过/待定) | choice | bool | text | scale',
              },
              multiSelect: {
                type: 'boolean',
                description:
                  'Allow more than one option for this item (choice/confirm/bool/scale). Use it ' +
                  'whenever the options can be combined: list every combinable action as its own ' +
                  'option plus a "none" option (e.g. A, B, 都不做) — never write a combined option ' +
                  'such as "A+B" in a single-choice list. The answer keeps every label in verdict ' +
                  '(joined by 、) and in selected[]. Defaults to false. `multi_select` is accepted ' +
                  'as an alias.',
              },
              multi_select: {
                type: 'boolean',
                description: 'Alias of multiSelect (the host`ask_user_question` spelling).',
              },
              label: { type: 'string', description: 'Item title.' },
              op: { type: 'string', description: 'For confirm items: the step the user performs.' },
              expect: { type: 'string', description: 'For confirm items: the expected result.' },
              boolDesc: { type: 'string', description: 'For bool items: the statement being accepted.' },
              boolLabel: { type: 'string', description: 'For bool items: the yes/no statement.' },
              detail: {
                type: 'string',
                description:
                  'Item explanation. The panel shows it as its own line under the title; the ' +
                  'native card folds it into the title. `expect` (confirm) and `boolDesc` (bool) ' +
                  'win over `detail`.',
              },
              header: { type: 'string', description: 'Short tag shown above the question.' },
              group: {
                type: 'string',
                description:
                  'Optional group label for large batches. Consecutive items with the same group ' +
                  'collapse under one heading in the panel, with 全通过/全待定 batch buttons.',
              },
              options: {
                type: 'array',
                description:
                  'For choice items. Only `choice` renders them: an explicit non-choice `type` ' +
                  '(e.g. `text`) wins and these are ignored. A non-empty options array with no ' +
                  '`type` is inferred as `choice`. Order them by importance with the recommended ' +
                  'option first: the panel numbers them A/B/C by array order, so do not write a ' +
                  'letter prefix — or a combination such as "A+B" — in `t`.',
                items: {
                  type: 'object',
                  properties: {
                    v: { type: 'string', description: 'Stored value, e.g. A.' },
                    t: { type: 'string', description: 'Display text.' },
                    label: { type: 'string', description: 'Alias of t.' },
                    d: {
                      type: 'string',
                      description: 'One-line option note shown under the label.',
                    },
                    exclusive: {
                      type: 'boolean',
                      description:
                        'Mark a mutually exclusive option such as "都不做"/"none" (alias: none). ' +
                        'Selecting it clears every other option, and selecting another option clears ' +
                        'it. A label that reads 都不做/无/none is treated as exclusive automatically.',
                    },
                  },
                },
              },
              min: { type: 'number', description: 'For scale items.' },
              max: { type: 'number', description: 'For scale items.' },
            },
          },
        },
        reviews: {
          type: 'array',
          description:
            'Submit several different reviews in ONE call. Each entry is { title, items } using the same ' +
            'item shape as the top-level items field. Requires a live panel; reviews from the same ' +
            'session are queued FIFO and different sessions stay independent. The call returns ' +
            'immediately with a review_id + queue position for every entry; resume each review ' +
            'separately with { review_id } (do not resend reviews). Cannot be combined with items, ' +
            'review_id or persist (pass persist when resuming an individual review).',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string', description: 'Title of this review.' },
              items: {
                type: 'array',
                description: 'Items to review, same shape as the top-level items field.',
                items: { type: 'object' },
              },
            },
            required: ['items'],
          },
        },
      },
      // Neither field alone is required: a first call needs items, a resumed call
      // only needs review_id, and execute states that contract explicitly.
      required: [],
    },
    output: {
      schema: { type: 'object' },
      render: function render(_args, value) {
        const text = value && typeof value === 'object' && typeof value.report_text === 'string'
          ? value.report_text
          : String(value);
        return [{ type: 'text', text }];
      },
    },
    async execute(args, exec) {
      // Explicit lang wins: a script or a panel-less host has no other source of
      // truth, and the README promises an explicit escape hatch. Then the language
      // the panel last reported, then the default. Each step uses matchLang so an
      // explicit but unsupported tag (lang: 'fr') falls through to the next
      // preference instead of pinning the review to the default language.
      const lang = matchLang(args && typeof args.lang === 'string' ? args.lang : null)
        ?? matchLang(panel && typeof panel.locale === 'string' ? panel.locale : null)
        ?? DEFAULT_LANG;
      // Re-read on every call: the Settings tab may change these mid-session.
      // The fallback mirrors DEFAULTS in config.js (1): every review uses the
      // panel unless the settings file raises the threshold above the item count.
      const panelThreshold = numberOf('panelThreshold', 1, 1);
      const maxItems = numberOf('maxItems', 100, 1);
      const allowExternalPersist = config.allowExternalPersist === true;
      // Relative persist paths belong to the caller, not to the host's profile cwd.
      const agentCwd = typeof exec.agent?.cwd === 'string' && exec.agent.cwd !== ''
        ? exec.agent.cwd
        : (typeof exec.agent?.session?.cwd === 'string' ? exec.agent.session.cwd : '');
      if (!exec.agent) throw localizeError(i18nError('err.needAgent'), lang);
      // BUG-015: the host refuses human-interaction calls from a subagent
      // (session.header.origin === 'subagent'). The panel path never goes
      // through ctx.userQuestions.ask, so enforce the same rule before any
      // work: no review, queue slot, card, or resume for a delegated caller.
      if (exec.agent.session?.header?.origin === 'subagent') {
        const delegated = i18nError('err.delegatedCaller');
        delegated.code = 'DELEGATED_CALLER';
        throw localizeError(delegated, lang);
      }

      // The slice ceiling is the review's own total wait, so a direct call may
      // pass wait_ms up to it and wait the review out in one call. run_code
      // callers keep their smaller explicit wait_ms inside the program budget.
      const earlyReviewId = args && typeof args.review_id === 'string' ? args.review_id.trim() : '';
      const earlyLive = earlyReviewId !== '' && panel !== null && typeof panel.peek === 'function'
        ? panel.peek(earlyReviewId)
        : null;
      const earlyCount = earlyLive !== null && Array.isArray(earlyLive.items)
        ? earlyLive.items.length
        : (Array.isArray(args && args.items) ? args.items.length : 0);
      const maxWaitMs = Math.max(WAIT_SLICE_MAX_MS, liveWaitMs(panel, earlyCount));
      // The configured slice (Settings → Advanced) bounds one call; the host
      // budget cannot be read here, so this is the only source for the default.
      const sliceDefault = panel !== null && Number.isFinite(panel.waitSliceMs) && panel.waitSliceMs > 0
        ? panel.waitSliceMs
        : WAIT_SLICE_MS;
      let slice;
      try {
        slice = clampSlice(args, maxWaitMs, sliceDefault);
      } catch (error) {
        throw localizeError(error, lang);
      }
      const sliceMs = slice.ms;
      const sessionId = typeof exec.agent.session?.id === 'string' ? exec.agent.session.id : null;
      const title = (args && args.title) || '';
      const persistPath = args && typeof args.persist === 'string' ? args.persist.trim() : '';

      // One result builder for both paths (fresh review and resumed review), so a
      // resumed call returns exactly the shape a first call would have returned.
      const finish = async (resultTitle, items, answer, surface, degraded, reviewId) => {
        const rows = buildRows(items, answer, lang);
        const banner = degraded === null ? '' : degradedBanner(lang, degraded, rows.length);
        const answeredAt = new Date().toISOString();
        const result = {
          title: resultTitle,
          cancelled: false,
          pending: false,
          surface,
          surface_reason: degraded,
          degraded: degraded !== null,
          ...(reviewId ? { review_id: reviewId } : {}),
          items: rows,
          summary: { total: rows.length, filled: rows.filter((row) => row.filled).length },
          report_text: buildReport(resultTitle, rows, lang, banner),
          answered_at: answeredAt,
        };
        if (persistPath) {
          try {
            result.persisted = await persistResult(persistPath, {
              ...result,
              answered_at: answeredAt,
            }, { allowExternal: allowExternalPersist, baseDir: agentCwd });
          } catch (error) {
            result.persisted = null;
            result.persist_error = String((error && error.message) || error);
          }
        }
        return result;
      };

      const cancelledResult = (resultTitle, surface, degraded, reviewId, total, code) => ({
        title: resultTitle,
        cancelled: true,
        pending: false,
        surface,
        surface_reason: degraded,
        degraded: degraded !== null,
        ...(reviewId ? { review_id: reviewId } : {}),
        cancel_reason: code,
        items: [],
        summary: { total, filled: 0 },
        report_text: cancelledReport(
          resultTitle,
          tr(lang, code === 'SKIPPED'
            ? 'cancel.skipped'
            : (code === 'CANCELLED' ? 'cancel.cancelled'
              : (code === 'PANEL_TIMEOUT' ? 'cancel.panelTimeout' : 'cancel.aborted'))),
          lang,
        ),
      });

      const queueOf = (review) => {
        if (panel === null || review === null || typeof panel.queueInfo !== 'function') return null;
        try { return panel.queueInfo(review.id); } catch { return null; }
      };

      // A full same-session queue is a direct refusal: the live panel already
      // works, so switching this review to the paged native card is not a
      // fallback, it is a second surface the person now has to fill in.
      const queueFullFailure = () => {
        const full = i18nError('err.panelQueueFull', {
          max: panel !== null && Number.isInteger(panel.maxQueue) ? panel.maxQueue : 0,
        });
        full.code = 'QUEUE_FULL';
        full.queue_full = true;
        // localizeError rebuilds the Error and only carries code/status; keep
        // the queue_full marker on the object the caller actually receives.
        const localized = localizeError(full, lang);
        localized.queue_full = true;
        return localized;
      };

      const pendingResult = (review, waitedMs, cut, queue = null) => {
        const queued = queue !== null && queue !== undefined && queue.queued === true;
        return {
          title: review.title,
          cancelled: false,
          pending: true,
          surface: 'panel',
          surface_reason: null,
          degraded: false,
          review_id: review.id,
          wait_slice_ms: Math.round(waitedMs),
          ...(queued ? { queued: true, queue_ahead: queue.ahead } : {}),
          items: [],
          summary: { total: review.items.length, filled: 0 },
          report_text: pendingReport(
            review.title,
            review.id,
            review.items.length,
            lang,
            Math.round(waitedMs / 1000),
            cut,
            queue,
          ),
        };
      };

      // ---- resume a live review (no items) ------------------------------
      const reviewId = args && typeof args.review_id === 'string' ? args.review_id.trim() : '';
      // Refuse on presence, not on whether trimming produced a usable id: a
      // number or blank review_id with reviews is still two inputs at once.
      const suppliedReviewId = args !== null && args !== undefined
        && args.review_id !== undefined && args.review_id !== null;
      if (suppliedReviewId && args.reviews !== undefined) {
        throw localizeError(i18nError('err.reviewsWithReviewId'), lang);
      }
      if (reviewId !== '') {
        if (panel === null || typeof panel.peek !== 'function') {
          throw localizeError(i18nError('err.reviewUnknown', { review_id: reviewId }), lang);
        }
        const live = panel.peek(reviewId);
        if (live === null) {
          const finished = typeof panel.recent === 'function' ? panel.recent(reviewId) : null;
          // The session boundary applies to a settled review as well: the live
          // branch rejects another session's id, so returning its saved verdicts
          // here would be a hole in the same rule.
          if (finished !== null && finished.sessionId !== null && finished.sessionId !== sessionId) {
            throw localizeError(i18nError('err.reviewSession', { review_id: reviewId }), lang);
          }
          if (finished !== null && finished.answer !== null) {
            return await finish(finished.title, finished.items, finished.answer, 'panel', null, finished.id);
          }
          if (finished !== null && finished.error !== null) {
            const code = finished.error && finished.error.code ? String(finished.error.code) : 'ASK_ABORTED';
            return cancelledResult(finished.title, 'panel', null, finished.id, finished.items.length, code);
          }
          throw localizeError(i18nError('err.reviewUnknown', { review_id: reviewId }), lang);
        }
        if (live.sessionId !== null && live.sessionId !== sessionId) {
          throw localizeError(i18nError('err.reviewSession', { review_id: reviewId }), lang);
        }
        const resumeStartedAt = Date.now();
        const resumed = await waitHeld(live, live.promise, sliceMs, exec.signal);
        if (resumed.time) {
          // On a host abort we waited less than the slice: report what we
          // actually waited, and hand back the review_id so the caller can
          // persist it and resume instead of starting a duplicate review.
          return pendingResult(live, resumed.aborted === true ? Math.max(0, Date.now() - resumeStartedAt) : sliceMs, slice, queueOf(live));
        }
        if (resumed.error) {
          // A review can be skipped, cancelled or timed out while the resumed
          // call is waiting. The first call turns that into a structured
          // cancelled result; the resumed call must do the same, not throw.
          const code = resumed.error && resumed.error.code
            ? String(resumed.error.code)
            : 'ASK_ABORTED';
          if (code === 'ASK_ABORTED' || code === 'CANCELLED' || code === 'SKIPPED' ||
            code === 'PANEL_TIMEOUT' || (exec.signal && exec.signal.aborted)) {
            return cancelledResult(live.title, 'panel', null, live.id, live.items.length, code);
          }
          throw resumed.error;
        }
        return await finish(live.title, live.items, resumed.answer, 'panel', null, live.id);
      }

      // ---- several different reviews in one call: the reviews array ----
      const requestedReviews = args === null || args === undefined ? undefined : args.reviews;
      if (requestedReviews !== undefined) {
        if (args.items !== undefined) {
          throw localizeError(i18nError('err.reviewsMixed'), lang);
        }
        if (persistPath !== '') {
          throw localizeError(i18nError('err.reviewsNoPersist'), lang);
        }
        if (!Array.isArray(requestedReviews) || requestedReviews.length === 0) {
          throw localizeError(i18nError('err.reviewsEmpty'), lang);
        }
        if (panel === null || typeof panel.begin !== 'function' || panel.available() !== true) {
          throw localizeError(i18nError('err.reviewsPanelOffline'), lang);
        }
        // A28 applies to this new-review entry too: no visible prose, no panel.
        await refuseWithoutPreamble(exec, lang);
        const prepared = [];
        for (let index = 0; index < requestedReviews.length; index += 1) {
          const entry = requestedReviews[index];
          if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
            throw localizeError(i18nError('err.reviewsEntry', { index }), lang);
          }
          let entryItems;
          try {
            entryItems = normalizeItems(entry.items);
          } catch (error) {
            throw localizeError(error, lang);
          }
          if (entryItems.length > maxItems) {
            const error = localizeError(i18nError('err.tooManyItems', { count: entryItems.length, max: maxItems }), lang);
            error.code = 'TOO_MANY_ITEMS';
            throw error;
          }
          let entryQuestions;
          try {
            entryQuestions = entryItems.map((item, itemIndex) => toQuestion(item, itemIndex, lang));
          } catch (error) {
            throw localizeError(error, lang);
          }
          prepared.push({
            title: typeof entry.title === 'string' ? entry.title : '',
            items: entryItems,
            questions: entryQuestions,
          });
        }
        // sameReview() collapses an identical live review into one (a useful
        // safety net for a resend). Inside ONE reviews array that would return
        // the same review_id twice and silently create fewer reviews than the
        // caller asked for, so reject that batch up front instead.
        const batchSignatures = new Set();
        for (let index = 0; index < prepared.length; index += 1) {
          const entry = prepared[index];
          const signature = JSON.stringify([
            entry.title,
            entry.items.map((item, itemIndex) => {
              const id = idOf(item, itemIndex);
              // sameReview() compares String(question); mirror that coercion so
              // e.g. label 1 and label "1" cannot slip past this duplicate check.
              return [id, String(titleOf(item, id, lang) ?? '')];
            }),
          ]);
          if (batchSignatures.has(signature)) {
            throw localizeError(i18nError('err.reviewsDuplicate', { index }), lang);
          }
          batchSignatures.add(signature);
        }
        const batchSession = exec.agent?.session?.id;
        const capacity = typeof panel.queueCapacity === 'function'
          ? panel.queueCapacity(batchSession)
          : Number.POSITIVE_INFINITY;
        if (prepared.length > capacity) {
          // A batch that does not fit is still the same queue-full contract as
          // a single review: callers branch on the error code (QUEUE_FULL).
          const full = localizeError(i18nError('err.reviewsCapacity', { count: prepared.length, max: capacity }), lang);
          full.code = 'QUEUE_FULL';
          full.queue_full = true;
          throw full;
        }
        const created = [];
        const rollbackCreated = () => {
          const aborted = localizeError(i18nError('err.panelAborted'), lang);
          aborted.code = 'CANCELLED';
          for (const { review, fresh } of created) {
            // sameReview() can return a review that existed before this batch;
            // a failed batch may only cancel the ones it created itself.
            if (!fresh) continue;
            try {
              if (review !== null && typeof review.reject === 'function') {
                review.rolledBack = true;
                review.promise?.catch?.(() => {});
                review.reject(aborted);
              } else if (typeof panel.cancel === 'function') {
                panel.cancel({ id: review.id, session: batchSession });
              }
            } catch {
              /* best-effort rollback; never hide the original begin failure */
            }
          }
          created.length = 0;
        };
        for (const entry of prepared) {
          const panelItems = entry.questions.map((question, index) => {
            const item = entry.items[index] ?? {};
            return {
              ...question,
              type: typeOf(item),
              question: titleOf(item, question.id, lang),
              detail: detailOf(item),
              group: String((item.group ?? item.header) || '').trim(),
            };
          });
          let started;
          try {
            started = panel.begin({
              title: entry.title,
              items: panelItems,
              signal: exec.signal,
              sessionId: batchSession,
              agent: exec.agent,
              timeoutMs: liveWaitMs(panel, panelItems.length),
              queue: true,
            });
          } catch (beginError) {
            rollbackCreated();
            if (beginError && beginError.queue_full === true) throw queueFullFailure();
            throw beginError;
          }
          created.push({
            review: started.review ?? { id: started.id, title: entry.title, items: panelItems },
            fresh: started.reused !== true,
          });
        }
        const details = created.map(({ review }) => {
          const info = typeof panel.queueInfo === 'function' ? panel.queueInfo(review.id) : null;
          const queued = info !== null && info.queued === true;
          return {
            review_id: review.id,
            title: review.title,
            total: Array.isArray(review.items) ? review.items.length : 0,
            queued,
            queue_ahead: queued ? info.ahead : 0,
          };
        });
        const batchTitle = args && typeof args.title === 'string' ? args.title : '';
        return {
          title: batchTitle,
          cancelled: false,
          pending: true,
          surface: 'panel',
          surface_reason: null,
          degraded: false,
          batch: true,
          review_ids: details.map((detail) => detail.review_id),
          reviews: details,
          items: [],
          summary: {
            total: details.reduce((sum, detail) => sum + detail.total, 0),
            filled: 0,
            reviews: details.length,
          },
          report_text: batchPendingReport(batchTitle, details, lang),
        };
      }

      // ---- start a new review -------------------------------------------
      let items;
      try {
        items = normalizeItems(args && args.items);
      } catch (error) {
        throw localizeError(error, lang);
      }
      if (items.length > maxItems) {
        const error = localizeError(
          i18nError('err.tooManyItems', { count: items.length, max: maxItems }),
          lang,
        );
        error.code = 'TOO_MANY_ITEMS';
        throw error;
      }
      let questions;
      try {
        questions = items.map((item, index) => toQuestion(item, index, lang));
      } catch (error) {
        throw localizeError(error, lang);
      }
      // A28: the panel mounts in the dock the moment the review exists, so a
      // review started without visible prose makes the panel appear before the
      // explanation. Refuse to start one until the assistant message that issued
      // this call carried a visible text block before its tool call. Resumed calls
      // already returned above and are not gated; hosts without a readable
      // session event log fail open.
      await refuseWithoutPreamble(exec, lang);
      // Two "mounted" states matter here:
      //  - live: a client polled within the presence window -> wait the full timeout;
      //  - warm: a client polled earlier but is idle now (background tab, reloaded
      //    page) -> offer the review with a short pickup window.
      // Only "never polled" means the panel really is absent. The old check treated
      // a warm-but-idle panel as absent and silently moved large reviews onto the
      // paged native card, where they were submitted half-answered.
      const thresholdMet = items.length >= panelThreshold;
      const panelLive = panel !== null && thresholdMet && panel.available() === true;
      const panelWarm = panel !== null && thresholdMet && !panelLive
        && typeof panel.known === 'function' && panel.known() === true;
      const panelUsable = panelLive || panelWarm;
      /** Why a multi-item review used the paged native card (null = not degraded). */
      let degraded = null;

      let answer = null;
      let surface = 'cards';
      let review = null;
      try {
        if (panelUsable) {
          surface = 'panel';
          // The panel also needs the raw group label, which AskUserQuestionItem
          // does not carry; questions stay untouched for the native-card path.
          const panelItems = questions.map((question, index) => {
            const item = items[index] ?? {};
            return {
              ...question,
              // Keep the caller's type: toQuestion emits the host card's
              // AskUserQuestion shape (options, no type), and inferring the type
              // from options alone turns text into confirm and confirm into
              // choice when a resumed review is folded back into rows.
              type: typeOf(item),
              // The card path folds the explanation into the title; the panel has
              // its own indented, secondary-coloured detail line, so give it back
              // the original title and the separate detail text.
              question: titleOf(item, question.id, lang),
              detail: detailOf(item),
              group: String((item.group ?? item.header) || '').trim(),
            };
          });
          let started = null;
          try {
            started = panel.begin({
              title,
              items: panelItems,
              signal: exec.signal,
              // The review belongs to the asking session: a panel rendered for
              // another session (or another workspace) must not show it.
              sessionId: exec.agent?.session?.id,
              // A submit with nobody waiting wakes this agent back (BUG-007).
              agent: exec.agent,
              // A warm-but-idle client gets only a short pickup window; a live one
              // keeps the full panel timeout.
              // The review's own total wait grows with the list; one configured slice
              // still bounds this single call.
              timeoutMs: panelLive ? liveWaitMs(panel, panelItems.length) : PANEL_PICKUP_MS,
              // A4: a live panel queues a review behind the one it is showing.
              // A full queue is refused directly (see the catch below); a warm
              // probe keeps the old BUSY path until the panel answers again.
              queue: panelLive,
            });
          } catch (panelError) {
            // A second review already owns the panel. The native card is a
            // working surface, so fall back instead of failing the call with BUSY.
            if (panelError && panelError.code === 'BUSY') {
              // A full queue never degrades to the native card: the panel is
              // live, it simply cannot take another review right now.
              if (panelError.queue_full === true) throw queueFullFailure();
              // The holder is this very session's own live review: a caller that
              // lost its review_id to a host abort, or a resend whose wording
              // drifted, must resume it instead of opening a second surface
              // (BUG-011). Hand the id back and stay on the panel.
              const holderId = typeof panelError.review_id === 'string' && panelError.review_id !== ''
                ? panelError.review_id
                : '';
              const holder = holderId !== '' && panel !== null && typeof panel.peek === 'function'
                ? panel.peek(holderId)
                : null;
              if (panelError.queue_full !== true && holder !== null && sessionId !== null && holder.sessionId === sessionId) {
                return {
                  title: holder.title || title,
                  cancelled: false,
                  pending: true,
                  busy: true,
                  surface: 'panel',
                  surface_reason: 'panel-busy',
                  degraded: false,
                  review_id: holder.id,
                  wait_slice_ms: 0,
                  items: [],
                  summary: { total: Array.isArray(holder.items) ? holder.items.length : 0, filled: 0 },
                  report_text: tr(lang, 'report.panelHeld', { review_id: holder.id }),
                };
              }
              // A live panel is not a missing panel: an unexplained BUSY is
              // refused directly too, instead of silently opening a second surface.
              if (panelLive) {
                const busy = i18nError('err.panelBusy');
                busy.code = 'PANEL_BUSY';
                throw localizeError(busy, lang);
              }
              surface = 'cards';
              degraded = 'panel-busy';
              // Another review owns the panel. The report explains that to the
              // agent, but the person clicking only saw the surface flip; say it on
              // the first card question too, and name what to finish first.
              const contested = questions.map((question, index) => (
                index === 0
                  ? { ...question, question: tr(lang, 'card.panelBusy') + question.question }
                  : question
              ));
              answer = await ctx.userQuestions.ask({
                questions: contested,
                agent: exec.agent,
                signal: exec.signal,
              });
            } else {
              throw panelError;
            }
          }
          if (started !== null) {
            // Real panels return the review record; a bare {id, promise} stub (older
            // tests, third-party callers) still gets a usable summary.
            review = started.review ?? { id: started.id, title, items: panelItems };
            // A4 (review): a review queued behind another review of the same session
            // is reported at once with its queue position, so the assistant can
            // reconsider whether this request is a duplicate or a mistake before
            // it keeps waiting. Resuming a queued review still waits a slice and
            // reports the position again when that slice ends.
            const queuedNow = queueOf(review);
            if (panelLive && queuedNow !== null && queuedNow.queued === true) {
              return pendingResult(review, 0, slice, queuedNow);
            }
            if (panelLive) {
              // Slice the wait: a host execution budget (run_code defaults to two
              // minutes) must be able to end this call without ending the review.
              const sliceStartedAt = Date.now();
              const sliced = await waitHeld(review, started.promise, sliceMs, exec.signal);
              if (sliced.time) {
                return pendingResult(review, sliced.aborted === true ? Math.max(0, Date.now() - sliceStartedAt) : sliceMs, slice, queueOf(review));
              }
              if (sliced.error) throw sliced.error;
              answer = sliced.answer;
            } else {
              // A warm-but-idle panel gets a short pickup window. This await is a
              // live waiter too: without counting it a submit would think nobody
              // is listening and steer a wake message into the next step of the
              // very call that is about to receive the verdicts. The 1 s margin
              // lets the panel's own timer reject first (it settles the review).
              const probeStartedAt = Date.now();
              const probed = await waitHeld(review, started.promise, PANEL_PICKUP_MS + 1000, exec.signal);
              if (probed.time) {
                if (probed.aborted === true) {
                  return pendingResult(review, Math.max(0, Date.now() - probeStartedAt), slice, queueOf(review));
                }
                // The probe ran out without a verdict: treat it like the panel's
                // own PANEL_TIMEOUT and fall back to the native card.
                surface = 'cards';
                degraded = 'panel-unreachable';
                review = null;
                answer = await ctx.userQuestions.ask({
                  questions,
                  agent: exec.agent,
                  signal: exec.signal,
                });
              } else if (probed.error) {
                // The short probe found nobody behind the panel: fall back to the
                // native card, but say so instead of pretending the review is intact.
                if (probed.error && probed.error.code === 'PANEL_TIMEOUT') {
                  surface = 'cards';
                  degraded = 'panel-unreachable';
                  // The card answer is not the timed-out panel review's verdict:
                  // do not hand its id back as if it were resumable.
                  review = null;
                  answer = await ctx.userQuestions.ask({
                    questions,
                    agent: exec.agent,
                    signal: exec.signal,
                  });
                } else {
                  throw probed.error;
                }
              } else {
                answer = probed.answer;
              }
            }
          }
        } else {
          if (panel !== null && thresholdMet) degraded = 'panel-unmounted';
          answer = await ctx.userQuestions.ask({
            questions,
            agent: exec.agent,
            signal: exec.signal,
          });
        }
      } catch (error) {
        const code = error && error.code ? String(error.code) : String((error && error.message) || error);
        if (code === 'QUEUE_FULL' || code === 'PANEL_BUSY') throw error;
        if (code === 'ASK_ABORTED' || code === 'CANCELLED' || code === 'SKIPPED' || code === 'PANEL_TIMEOUT' ||
          (exec.signal && exec.signal.aborted)) {
          return cancelledResult(title, surface, degraded, review ? review.id : null, items.length, code);
        }
        const wrapped = localizeError(i18nError('err.askFailed', { code }), lang);
        wrapped.code = code;
        wrapped.cause = error;
        throw wrapped;
      }

      return await finish(title, items, answer, surface, degraded, review ? review.id : null);
    },
  };
}
