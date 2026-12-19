/**
 * The panel channel: a host-side waiting room for `batch_review` calls that are
 * too large for the native paged card.
 *
 * The client half (`lib/client.js`) mounts one panel in `conversation.input.dock`
 * and polls `GET /api/batch-review/state`. While a review waits, the panel shows
 * every item on one screen; submitting it `POST`s back here and settles the tool
 * call. The native card stays the fallback: if no client has polled recently the
 * tool never waits for a panel that cannot answer.
 *
 * One review is active at a time — a review is a human interaction, and a second
 * concurrent one would overwrite the first panel. A second `begin()` is refused
 * so the caller can fall back instead of silently waiting.
 *
 * Submitting is authorised by a per-process token that the page reads from the
 * poll payload. `/state` is readable from the page itself but carries no CORS
 * header, so a cross-origin page cannot read the token.
 *
 * Every route first checks the TCP peer address (`socket.remoteAddress`) against
 * the loopback range (127/8, `::1` and IPv4-mapped 127/8), which is the primary
 * guard, and then the Host header against the loopback names the panel can
 * legitimately be reached by. Host and Origin alone are not enough: under DNS
 * rebinding a remote page resolves its own
 * name to 127.0.0.1, so its Origin host equals the Host header and that
 * comparison passes. A non-loopback peer therefore means "this request did not
 * come from the panel", whatever Origin says: the panel only ever serves a
 * loopback peer, with no opt-out. A local process can still read `/state` — the
 * same process could read the review files on disk, so that is out of scope
 * here.
 *
 * Every state-changing route, including both methods of `/config`, must present
 * the token; the settings page reads it from `GET /state?probe=token`, a probe
 * that deliberately does not claim the panel is mounted.
 */

import { randomUUID, timingSafeEqual } from 'node:crypto';

import { DEFAULT_LANG, cancelReasonText, normalizeLang, tr } from './i18n.js';

/** Route prefix; the client appends this to the document base. */
export const ROUTE_BASE = '/api/batch-review';

// Large batches are a supported case: a 100k-item review carries a ~17 MB
// payload and a ~4 MB answer. Keep the cap well above that while still
// refusing unbounded uploads.
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;
/** Fallback wait slice: the stock 120 s run_code budget minus 10 s to finish. */
const DEFAULT_WAIT_SLICE_MS = 110 * 1000;
/** Header carrying the submit token handed to the page by `GET /state`. */
const TOKEN_HEADER = 'x-batch-review-token';
/** Floor for settled reviews kept per session for a late resume (newest last). */
const RECENT_REVIEWS = 3;
/** Hard global LRU ceiling for settled reviews across every session. */
const RECENT_REVIEWS_TOTAL = 500;
/** Default live reviews that may wait behind the active one before begin() refuses with BUSY.
 * The config layer's maxQueue setting overrides this (default 10). */
const MAX_QUEUED_REVIEWS = 10;
/**
 * How long a client poll keeps the panel considered mounted.
 *
 * This has to outlive the client's own retry maths or a single slow request
 * would make a live panel look unmounted: the client polls every 1.5 s while a
 * review waits (2.5 s while idle) with an 8 s request timeout, so the worst case
 * between two successful polls is 8 s + 2.5 s. 15 s leaves room above that.
 */
const PRESENCE_TTL_MS = 15000;

/** Constant-time token comparison; a length mismatch is refused outright. */
function tokenEquals(value, expected) {
  if (typeof value !== 'string' || typeof expected !== 'string') return false;
  const left = Buffer.from(value, 'utf8');
  const right = Buffer.from(expected, 'utf8');
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  response.end(payload);
}

async function readJsonBody(request, maxBodyBytes = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBodyBytes) {
      const error = new Error('body too large');
      error.code = 'TOO_LARGE';
      throw error;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (text === '') return null;
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** A browser sends Origin on a state-changing POST; a local script does not. */
function crossOrigin(request) {
  const origin = request?.headers?.origin;
  if (typeof origin !== 'string' || origin.trim() === '') return false;
  const host = request?.headers?.host;
  if (typeof host !== 'string' || host.trim() === '') return true;
  try {
    return new URL(origin).host !== host.trim();
  } catch {
    return true;
  }
}

/** Dotted IPv4 (including the 1-4 part forms) to its four bytes, or null. */
function ipv4Bytes(text) {
  const parts = text.split('.');
  if (parts.length === 0 || parts.length > 4) return null;
  const numbers = [];
  for (const part of parts) {
    if (!/^[0-9]{1,3}$/.test(part)) return null;
    numbers.push(Number(part));
  }
  for (const number of numbers.slice(0, -1)) {
    if (number > 255) return null;
  }
  // inet_aton packing: `127.1` names 127.0.0.1, `127` names 127.0.0.0.
  const last = numbers[numbers.length - 1];
  const remaining = 4 - (numbers.length - 1);
  if (last >= 256 ** remaining) return null;
  let value = last;
  for (let index = 0; index < numbers.length - 1; index += 1) {
    value += numbers[index] * 256 ** (3 - index);
  }
  return [(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255];
}

/** Eight 16-bit groups of an IPv6 address, or null when it is not one. */
function ipv6Groups(text) {
  let source = text;
  const zone = source.indexOf('%');
  if (zone !== -1) source = source.slice(0, zone);
  if (source === '') return null;
  const double = source.indexOf('::');
  if (double !== -1 && source.indexOf('::', double + 2) !== -1) return null;

  const groupsOf = (part) => {
    if (part === '') return [];
    const pieces = part.split(':');
    const groups = [];
    for (let index = 0; index < pieces.length; index += 1) {
      const piece = pieces[index];
      if (piece.includes('.')) {
        // An embedded IPv4 tail is only legal as the final piece.
        if (index !== pieces.length - 1) return null;
        const bytes = ipv4Bytes(piece);
        if (bytes === null) return null;
        groups.push((bytes[0] << 8) | bytes[1], (bytes[2] << 8) | bytes[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(piece)) return null;
        groups.push(parseInt(piece, 16));
      }
    }
    return groups;
  };

  if (double !== -1) {
    const head = groupsOf(source.slice(0, double));
    const tail = groupsOf(source.slice(double + 2));
    if (head === null || tail === null) return null;
    const missing = 8 - head.length - tail.length;
    if (missing < 1) return null;
    return [...head, ...Array(missing).fill(0), ...tail];
  }
  const groups = groupsOf(source);
  return groups !== null && groups.length === 8 ? groups : null;
}

/**
 * Canonical form of an IP address for comparison, or null when `value` is not
 * one. IPv4-mapped IPv6 (`::ffff:a.b.c.d`) folds to its IPv4 form, so the two
 * spellings Node reports for one peer compare equal. `localhost` is kept as a
 * name: it is accepted as a Host, but it is not a TCP address.
 */
function normalizeAddress(value) {
  if (typeof value !== 'string') return null;
  let text = value.trim().toLowerCase();
  if (text.length > 1 && text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  if (text === '') return null;
  if (text === 'localhost') return 'localhost';
  if (text.includes(':')) {
    const groups = ipv6Groups(text);
    if (groups === null) return null;
    const mapped = groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
    if (mapped) {
      return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join('.');
    }
    return groups.map((group) => group.toString(16)).join(':');
  }
  const bytes = ipv4Bytes(text);
  return bytes === null ? null : bytes.join('.');
}

/** True when `value` is an address on this machine (127/8, ::1, mapped 127/8). */
function isLoopbackAddress(value) {
  const address = normalizeAddress(value);
  if (address === null || address === 'localhost') return false;
  if (address.includes(':')) return address === '0:0:0:0:0:0:0:1';
  return address.split('.')[0] === '127';
}

/**
 * Loopback names the panel can be served from; a rebound page sends its own.
 *
 * The peer check (`isLoopbackAddress`) is the primary guard and every route
 * performs it first. That is what makes the missing-Host branch below safe: an
 * HTTP/1.0 client or an in-process harness sends no Host, and a browser — which
 * always sends one — can only reach this code from a loopback peer anyway.
 */
function hostAllowed(request) {
  const raw = request?.headers?.host;
  if (typeof raw !== 'string' || raw.trim() === '') return true;
  let hostname;
  try {
    hostname = new URL('http://' + raw.trim()).hostname;
  } catch {
    return false;
  }
  const bare = hostname.startsWith('[') && hostname.endsWith(']')
    ? hostname.slice(1, -1)
    : hostname;
  const normalized = normalizeAddress(bare);
  if (bare.toLowerCase() === 'localhost' || normalized === 'localhost') return true;
  if (normalized !== null && isLoopbackAddress(normalized)) return true;
  // A host bound to another address (or an explicit test server) still counts:
  // compare against the socket's own local address in the same normalised form,
  // so `::ffff:127.0.0.1` and `127.0.0.1` are one address.
  const local = normalizeAddress(request?.socket?.localAddress);
  if (local !== null && local !== 'localhost' && local === normalized) return true;
  return false;
}

/**
 * Why a route must refuse this request, or null when it may proceed.
 *
 * The peer address is checked first and is the main defence: a rebound page
 * still connects from its own non-loopback address, so matching the Host to the
 * socket's local address cannot buy it access. A test harness that calls a route
 * handler without a socket (an in-process request, not a TCP one) is refused
 * like any other non-loopback peer: there is no opt-out.
 */
function requestRefusal(request) {
  if (!isLoopbackAddress(request?.socket?.remoteAddress)) {
    return 'request refused: the panel only serves loopback clients';
  }
  if (!hostAllowed(request)) return 'cross-origin request refused';
  if (crossOrigin(request)) return 'cross-origin request refused';
  return null;
}

/** `GET /state?probe=token` reads the token without claiming panel presence. */
function isTokenProbe(request) {
  try {
    return new URL(String(request?.url ?? ''), 'http://127.0.0.1').searchParams.get('probe') === 'token';
  } catch {
    return false;
  }
}

/**
 * A label that reads as "none of these" is mutually exclusive in a multi-select.
 * The match is on the whole label, never a substring: "无说明" is a normal
 * option, only a bare "无" means none-of-them.
 */
function isExclusiveLabel(label) {
  const normalized = String(label).replace(/\s+/g, '').toLowerCase();
  return normalized === '都不做' || normalized === '都不要' || normalized === '全都不做' ||
    normalized === '无' || normalized === 'none' || normalized === 'neither' ||
    normalized === 'noaction';
}

let sequence = 0;

/**
 * True when `review` is the review this caller is sending again.
 *
 * A caller whose wait slice expired sometimes resends the same items instead of
 * resuming with `review_id`. Treating that as a second review refused it with
 * BUSY, which degraded it onto the native card and discarded whatever the user
 * had already typed into the panel — the surface flipped mid-fill. The two calls
 * describe one review, so the live one is reused instead.
 */
function sameReview(review, title, items, sessionId) {
  if (review === null || review === undefined || review.settled === true) return false;
  if (review.title !== (title || '')) return false;
  // Reuse only when both sides name the same session — including both naming
  // none. A session-less resend must not adopt another session's review, and a
  // session-pinned resend must not adopt a session-less one.
  const owner = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;
  if (review.sessionId !== owner) return false;
  const before = Array.isArray(review.items) ? review.items : [];
  const now = Array.isArray(items) ? items : [];
  if (before.length !== now.length) return false;
  try {
    // Identity is the item id plus the title the user reads. A resend that only
    // reworded its detail/expectation (or reordered the same ids) is the same
    // review — strict JSON equality here turned a wording tweak into BUSY and
    // a degraded native card (BUG-011).
    return before.every((item, index) => {
      const other = now[index];
      if (other === null || typeof other !== 'object') return false;
      if (String(item?.id ?? '') !== String(other?.id ?? '')) return false;
      if (String(item?.question ?? '') !== String(other?.question ?? '')) return false;
      return true;
    });
  } catch {
    return false;
  }
}

/**
 * True when the host agent is not inside a running turn. The host Agent exposes
 * `status` ('idle' | 'running'); a stub without it keeps the old always-wake
 * behaviour. A submit that lands mid-turn must NOT queue a next-turn followup:
 * the running turn is still in control and collects the answer with its own
 * resume, so a queued wake would arrive later as a stale reminder (BUG-014).
 */
function agentIdle(asker) {
  try {
    return asker?.status === undefined || asker.status === 'idle';
  } catch {
    return true;
  }
}

/** Per-session scheduling bucket key: a session id, or '' for session-less reviews. */
function bucketKey(sessionId) {
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : '';
}

export class BatchReviewPanel {
  /**
   * @param {{ logger?: object, timeoutMs?: number, maxBodyBytes?: number,
   *   virtualThreshold?: number, unrefTimer?: boolean, token?: string }} [options]
   *   `unrefTimer` (default true) keeps the wait timer from holding the process
   *   open; tests run their own event loop and pass false so the timer can fire.
   */
  constructor(options = {}) {
    this.logger = options.logger;
    this.timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
    // One call's wait slice. The host run_code budget cannot be read from a
    // plugin, so this is configured (Settings → Advanced) and handed to
    // clampSlice by the tool.
    this.waitSliceMs = Number.isFinite(options.waitSliceMs) && options.waitSliceMs > 0
      ? options.waitSliceMs
      : DEFAULT_WAIT_SLICE_MS;
    this.maxBodyBytes = Number.isFinite(options.maxBodyBytes) && options.maxBodyBytes > 0
      ? options.maxBodyBytes
      : MAX_BODY_BYTES;
    this.virtualThreshold = Number.isInteger(options.virtualThreshold) && options.virtualThreshold > 0
      ? options.virtualThreshold
      : 500;
    this.unrefTimer = options.unrefTimer !== false;
    /** Settings tab bridge; null when the host wired no settings file. */
    this.settings = options.settings ?? null;
    /** Submit token. Random per panel; only the page that polls sees it. */
    this.token = typeof options.token === 'string' && options.token !== '' ? options.token : randomUUID();
    /**
     * A4 (after review): scheduling is per session, not one global slot. Each
     * session has its own active review (so different sessions pop up normally
     * in their own conversation dock) and its own FIFO queue for additional
     * reviews from that same session. Key '' holds session-less reviews, which
     * stay visible to any poller as before. Each bucket is `{ current, queue }`.
     */
    this.buckets = new Map();
    this.maxQueue = Number.isInteger(options.maxQueue) && options.maxQueue >= 0
      ? options.maxQueue
      : MAX_QUEUED_REVIEWS;
    /**
     * The most recent review that settled (answer or error), kept so a caller
     * that missed the submit by a few seconds can still collect its verdicts
     * with the same review id instead of starting over.
     */
    this.lastReview = null;
    /**
     * Bounded ring of settled reviews, newest last. One slot lost a review's
     * verdicts as soon as another review settled before the woken caller came
     * back to collect them (BUG-013).
     */
    this.recentReviews = [];
    /**
     * Bumped by dispose(). A settlement's own microtasks must not put a review
     * back into the cache after an unload cleared it; only the current mount
     * keeps records. A review begun after the unload gets the new generation.
     */
    this.disposeEpoch = 0;
    this.lastPoll = 0;
    this.polled = false;
    /**
     * Language the client last reported on `/state`. The host has no locale
     * service, so this is how an English UI gets English errors, option labels
     * and report text; it starts at the default until the first poll.
     */
    this.locale = DEFAULT_LANG;
  }

  /** A client polled within the presence window: the panel can be reached. */
  available(now = Date.now()) {
    return this.polled && now - this.lastPoll <= PRESENCE_TTL_MS;
  }

  /**
   * True once a client polled at any point in this process, even if the last poll
   * is now stale. A stale-but-known panel is worth a short pickup probe: the page
   * may sit in a background tab (browsers throttle its timers well past the 15 s
   * presence window) or have just been reloaded. Treating that as "no panel" used
   * to drop a large review onto the paged native card, which truncates answers.
   */
  known() {
    return this.polled;
  }

  touch() {
    this.polled = true;
    this.lastPoll = Date.now();
  }

  /** Remember the UI language the polling page reported (`?locale=en`). */
  learnLocale(request) {
    try {
      const url = new URL(String(request?.url ?? ''), 'http://127.0.0.1');
      const value = url.searchParams.get('locale');
      if (value !== null) this.locale = normalizeLang(value);
    } catch {
      /* a malformed URL must never break polling */
    }
  }

  /** The session the polling page is currently showing (`?session=<id>`). */
  pollSession(request) {
    try {
      const url = new URL(String(request?.url ?? ''), 'http://127.0.0.1');
      const value = url.searchParams.get('session');
      return typeof value === 'string' && value !== '' ? value : null;
    } catch {
      return null;
    }
  }

  /** Build a localised error for a message key (optionally with a code). */
  fail(key, code, vars = {}) {
    const error = new Error(tr(this.locale, key, vars));
    if (code !== undefined) error.code = code;
    return error;
  }

  /**
   * What the panel renders on every poll. Never leaks the resolver.
   *
   * A review belongs to the session that asked for it, so another session (or
   * another workspace, which is a different session) polling the same host does
   * not see it. A poller that names no session cannot prove it is the owner, so
   * a pinned review stays hidden from it too; only a review that is not pinned
   * to any session is visible everywhere.
   */
  state(sessionId = null) {
    const ownKey = bucketKey(sessionId);
    const ownBucket = this.buckets.get(ownKey) ?? null;
    // A session sees its own active review; a poller without a live review of
    // its own still sees a session-less one (old behaviour: unpinned reviews are
    // visible to any poller).
    let visible = ownBucket !== null ? ownBucket.current : null;
    if (visible === null && ownKey !== '') {
      const unscoped = this.buckets.get('');
      if (unscoped !== undefined) visible = unscoped.current;
    }
    // Cross-session notices carry only what the other session's dock needs to
    // name the review and jump there — never its items or resolver.
    const notice = (review, queued, ahead) => ({
      // BUG-016: the stable review id is what an ignored notice is remembered by;
      // created_at/created_seq/title are ordering and display data only.
      review_id: review.id,
      session_id: review.sessionId,
      title: review.title,
      count: Array.isArray(review.items) ? review.items.length : 0,
      queued,
      ahead,
      // Creation time lets the dock order queued and cross-session notices
      // together: oldest at the bottom, newest at the top. created_seq breaks
      // ties when several reviews start in the same millisecond.
      created_at: new Date(review.createdAt).toISOString(),
      created_seq: review.createdSeq,
    });
    const waiting = [];
    const queued = [];
    for (const [key, bucket] of this.buckets) {
      if (bucket.current !== null && bucket.current !== visible) {
        waiting.push(notice(bucket.current, false, 0));
      }
      bucket.queue.forEach((review, index) => {
        const entry = notice(review, true, index + 1);
        if (key === ownKey) queued.push(entry);
        else waiting.push(entry);
      });
    }
    return {
      available: this.available(),
      virtual_threshold: this.virtualThreshold,
      max_queue: this.maxQueue,
      token: this.token,
      pending: visible === null
        ? null
        : {
            id: visible.id,
            title: visible.title,
            items: visible.items,
            created_at: new Date(visible.createdAt).toISOString(),
            session_id: visible.sessionId,
          },
      waiting,
      queued,
    };
  }

  /** Whether a pending review may be shown to the polling session. */
  matchesSession(pending, sessionId) {
    if (typeof pending.sessionId !== 'string' || pending.sessionId === '') return true;
    // The pending review is pinned: only a non-empty, exactly equal id is the
    // owner. An omitted/null/empty session is not evidence of ownership.
    return typeof sessionId === 'string' && sessionId !== '' && pending.sessionId === sessionId;
  }

  /**
   * Ask through the panel and wait for the submit.
   *
   * A review deliberately outlives one tool call: a caller running under a short
   * execution budget (a `run_code` call defaults to two minutes) must be able to
   * return early and ask again. Aborting the tool call therefore no longer
   * destroys the review — only a submit, an explicit cancel, or the total
   * `timeoutMs` deadline settles it. The caller collects the verdicts either by
   * awaiting the same promise again or through `recentAnswer(id)` after it
   * settled, so a half-filled panel is never lost to a host deadline.
   *
   * @param {{ title: string, items: object[], signal?: AbortSignal, sessionId?: string,
   *   timeoutMs?: number }} request
   * @returns {{ id: string, promise: Promise<object>, review: object }}
   */
  begin({ title, items, signal, sessionId, timeoutMs, agent, queue = false }) {
    const key = bucketKey(sessionId);
    let bucket = this.buckets.get(key);
    if (bucket === undefined) {
      bucket = { current: null, queue: [] };
      this.buckets.set(key, bucket);
    }
    // A resend of the same review within this session is a resume: hand the
    // live one back (active or queued) so the caller keeps waiting on it.
    const live = bucket.current === null ? bucket.queue.slice() : [bucket.current, ...bucket.queue];
    for (const existing of live) {
      if (sameReview(existing, title, items, sessionId)) {
        // The caller needs to know this handle predates the current call: a
        // failed batch must never cancel a review it merely reused.
        return { id: existing.id, promise: existing.promise, review: existing, reused: true };
      }
    }
    if (signal !== undefined && signal !== null && signal.aborted === true) {
      throw this.fail('err.panelAborted', 'CANCELLED');
    }
    // Per-session scheduling: a second review from the SAME session waits in that
    // session's FIFO queue when the caller opted in (the tool does while a client
    // is live). Different sessions have different buckets and never wait for each
    // other. Without the opt-in, or when the same-session queue is full, the old
    // BUSY contract stands so the caller can degrade to cards.
    const queued = bucket.current !== null;
    if (queued && !queue) throw this.busy(bucket.current);
    if (queued && bucket.queue.length >= this.maxQueue) throw this.busy(bucket.current, true);
    sequence += 1;
    const id = 'br-' + Date.now().toString(36) + '-' + sequence.toString(36);

    // 0 or Infinity means "no limit": the review stays live until it is
    // submitted, cancelled or torn down, and no timeout timer is armed. A queued
    // review's timer runs from creation too: the total wait budget includes the
    // time it spends waiting for its turn.
    const requestedLimit = Number.isFinite(timeoutMs) ? timeoutMs : this.timeoutMs;
    const unlimited = requestedLimit === Infinity || !(Number.isFinite(requestedLimit) && requestedLimit > 0);
    const limitMs = requestedLimit;
    // The mount generation this review belongs to; a dispose() invalidates it.
    const epoch = this.disposeEpoch;
    let timer = null;
    let settled = false;
    let resolveOuter;
    let rejectOuter;

    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      // The handle is nulled as well as cleared, so dispose() (and the tests) can
      // prove the panel left no timeout behind.
      review.timer = null;
      const queuedIndex = bucket.queue.indexOf(review);
      if (queuedIndex !== -1) bucket.queue.splice(queuedIndex, 1);
      if (bucket.current !== null && bucket.current.id === id) bucket.current = null;
      // Record the outcome synchronously: a caller resumed in the same tick as a
      // submit must find the verdicts through recent()/recentAnswer(), not race
      // the promise's microtask.
      review.settled = true;
      if (fn === rejectOuter) review.error = value;
      else review.answer = value;
      if (epoch === this.disposeEpoch) this.remember(review);
      // The agent is only needed while a submit/cancel might wake it. Keeping
      // it on the settled record would let the cache retain whole sessions.
      review.agent = null;
      fn(value);
      // The next review queued for this same session takes its freed slot
      // immediately, inside the same synchronous settlement, so /state never
      // reports an empty gap. Other sessions are untouched.
      this.promote(bucket);
      if (this.buckets.get(key) === bucket && bucket.current === null && bucket.queue.length === 0) {
        this.buckets.delete(key);
      }
    };

    /** The panel's review record; also the resumable handle returned to callers. */
    const review = {
      id,
      title: title || '',
      items,
      // The asking session: another session (or workspace) must not render it.
      sessionId: typeof sessionId === 'string' && sessionId !== '' ? sessionId : null,
      createdAt: Date.now(),
      // Monotonic creation order (same-millisecond reviews share createdAt).
      createdSeq: sequence,
      settled: false,
      answer: null,
      error: null,
      resolve: null,
      reject: null,
      // The timeout handle; null once settled. Kept on the record so a teardown
      // can be verified to have cancelled it.
      timer: null,
      // The agent that asked, so a submit with nobody waiting can wake it back
      // instead of orphaning the verdicts (BUG-007). `waiters` counts live calls
      // currently awaiting the promise, including resumed ones.
      agent: agent ?? null,
      waiters: 0,
    };

    const promise = new Promise((resolve, reject) => {
      resolveOuter = resolve;
      rejectOuter = reject;
      review.resolve = (answers) => settle(resolveOuter, { answers });
      review.reject = (error) => settle(rejectOuter, error);
      if (!unlimited) {
        timer = setTimeout(() => {
          settle(reject, this.fail('err.panelTimeout', 'PANEL_TIMEOUT'));
        }, limitMs);
        review.timer = timer;
        if (this.unrefTimer && typeof timer.unref === 'function') timer.unref();
      }
    });

    // The promise is part of the resumable handle: a caller that waited one
    // slice must be able to await the same review again later.
    review.promise = promise;

    // Track the outcome without swallowing the caller's own rejection: both
    // handlers return normally, so the chained promise never rejects.
    promise.then(
      (value) => {
        review.settled = true;
        review.answer = value;
        if (epoch === this.disposeEpoch) this.remember(review);
      },
      (error) => {
        review.settled = true;
        review.error = error;
        if (epoch === this.disposeEpoch) this.remember(review);
      },
    );

    if (queued) bucket.queue.push(review);
    else bucket.current = review;
    return { id, promise, review };
  }

  /** A BUSY error naming the session's active review. `queueFull` marks the ceiling case. */
  busy(review, queueFull = false) {
    const error = this.fail('err.panelBusy', 'BUSY');
    error.review_id = review.id;
    error.session_id = review.sessionId;
    if (queueFull) error.queue_full = true;
    return error;
  }

  /** Promote the first still-live review queued for this session once its active one settled. */
  promote(bucket) {
    if (bucket.current !== null) return;
    while (bucket.queue.length > 0) {
      const next = bucket.queue.shift();
      if (next.settled === true) continue;
      bucket.current = next;
      return;
    }
  }

  /** The still-waiting review with this id — active or queued, any session — or null. */
  peek(id) {
    for (const bucket of this.buckets.values()) {
      if (bucket.current !== null && bucket.current.id === id) return bucket.current;
      for (const review of bucket.queue) {
        if (review.id === id) return review;
      }
    }
    return null;
  }

  /** Every currently active review, one per session bucket. */
  activeReviews() {
    const active = [];
    for (const bucket of this.buckets.values()) {
      if (bucket.current !== null) active.push(bucket.current);
    }
    return active;
  }

  /**
   * Position of a live review inside its own session: { queued, ahead }.
   * ahead counts the reviews of that session before it (0 for the active one,
   * 1 for the first queued one). Null when the id is not live any more.
   */
  queueInfo(id) {
    for (const bucket of this.buckets.values()) {
      if (bucket.current !== null && bucket.current.id === id) return { queued: false, ahead: 0 };
      const index = bucket.queue.findIndex((review) => review.id === id);
      if (index !== -1) return { queued: true, ahead: index + 1 };
    }
    return null;
  }

  /** How many new reviews this session can still accept (active slot + queue ceiling). */
  queueCapacity(sessionId = null) {
    const bucket = this.buckets.get(bucketKey(sessionId));
    if (bucket === undefined) return this.maxQueue + 1;
    if (bucket.current === null) return Math.max(0, this.maxQueue + 1 - bucket.queue.length);
    return Math.max(0, this.maxQueue - bucket.queue.length);
  }

  /**
   * Remember a settled review for a later resume (newest last).
   *
   * A session can have up to maxQueue + 1 live reviews at once (one active plus
   * its queue), and `reviews` creates that whole batch together. A single
   * global ring of three lost already-submitted verdicts when those settled
   * before the caller resumed them. Keep one full batch's worth per session;
   * another session's settlements must not evict this session's results. The
   * oldest entries of each session are still dropped once that bound is hit.
   * A global LRU ceiling also bounds the whole cache across sessions.
   */
  remember(review) {
    // A batch rollback settles reviews the caller never received an id for;
    // keep those CANCELLED records out of the cache so repeated failures
    // cannot evict verdicts that are still collectable.
    if (review !== null && review !== undefined && review.rolledBack === true) return;
    this.lastReview = review;
    const list = Array.isArray(this.recentReviews) ? this.recentReviews : [];
    const seen = list.indexOf(review);
    if (seen !== -1) list.splice(seen, 1);
    list.push(review);
    const limit = Math.max(RECENT_REVIEWS, this.maxQueue + 1);
    const counts = new Map();
    for (let index = list.length - 1; index >= 0; index -= 1) {
      const key = bucketKey(list[index].sessionId);
      const count = (counts.get(key) ?? 0) + 1;
      if (count > limit) list.splice(index, 1);
      else counts.set(key, count);
    }
    if (list.length > RECENT_REVIEWS_TOTAL) {
      list.splice(0, list.length - RECENT_REVIEWS_TOTAL);
    }
    this.recentReviews = list;
  }

  /** The settled review with this id (answer or error), or null. */
  recent(id) {
    const list = Array.isArray(this.recentReviews) ? this.recentReviews : [];
    for (let index = list.length - 1; index >= 0; index -= 1) {
      if (list[index] !== null && list[index].id === id) return list[index];
    }
    const last = this.lastReview;
    if (last === null || last.id !== id) return null;
    return last;
  }

  /** The answer of a review that already settled, or null. */
  recentAnswer(id) {
    const found = this.recent(id);
    return found === null ? null : found.answer;
  }

  /**
   * Whether the request may settle `pending`.
   *
   * The token is per process, so every page the host serves holds it, and
   * `state()` hides another session's review — but without this check a page in
   * a different session could still submit or cancel it blindly. When the review
   * is pinned, the payload must name a non-empty, exactly equal session; an
   * omitted/null/empty session is a mismatch, not a free pass. A review that is
   * not pinned to any session has nothing to compare against and stays open.
   */
  sessionMatches(pending, payload) {
    if (typeof pending.sessionId !== 'string' || pending.sessionId === '') return true;
    const reported = payload !== null && typeof payload === 'object'
      ? (payload.session ?? payload.session_id)
      : undefined;
    return typeof reported === 'string' && reported !== '' && reported === pending.sessionId;
  }

  /**
   * The HTTP surface requires a well-formed review id on submit and cancel.
   *
   * `submit()` and `cancel()` enforce the same rule; the route checks first so
   * a page (or a script) that posts without an id gets a 400 before any answer
   * validation, and never settles whichever review happens to be live.
   */
  requirePayloadId(body) {
    const active = this.activeReviews();
    // No active review at all: let submit()/cancel() report their own NOT_PENDING/no-op.
    if (active.length === 0) return;
    const id = body !== null && typeof body === 'object' ? body.id : undefined;
    if (typeof id !== 'string' || id === '' || !active.some((review) => review.id === id)) {
      throw this.fail('err.reviewIdMismatch', 'BAD_ID');
    }
  }

  /** Validate and settle one submitted answer batch (targeted by its review id). */
  submit(payload) {
    const active = this.activeReviews();
    if (active.length === 0) throw this.fail('err.noPendingReview', 'NOT_PENDING');
    if (payload === null || typeof payload !== 'object') {
      throw this.fail('err.submitNotObject', 'BAD_PAYLOAD');
    }
    const targetId = typeof payload.id === 'string' ? payload.id : '';
    const pending = active.find((review) => review.id === targetId);
    if (pending === undefined) {
      throw this.fail('err.reviewIdMismatch', 'BAD_ID');
    }
    if (!this.sessionMatches(pending, payload)) {
      throw this.fail('err.reviewSession', 'SESSION_MISMATCH', { review_id: pending.id });
    }
    const raw = payload.answers;
    if (!Array.isArray(raw)) {
      throw this.fail('err.answersNotArray', 'BAD_PAYLOAD');
    }
    const answers = [];
    for (const entry of raw) {
      if (entry === null || typeof entry !== 'object') continue;
      const id = typeof entry.id === 'string' ? entry.id.trim() : '';
      if (id === '') continue;
      answers.push({
        id,
        selected: Array.isArray(entry.selected) ? entry.selected.filter((v) => typeof v === 'string') : [],
        ...typeof entry.custom === 'string' && entry.custom.trim() !== '' ? { custom: entry.custom.trim() } : {},
      });
    }
    // A multi-select may carry a mutually exclusive option ("都不做"/"none"). The
    // client enforces that, but a stale page must not be able to submit it
    // alongside another option: reject it instead of folding a self-contradictory
    // verdict into the report.
    const items = Array.isArray(pending.items) ? pending.items : [];
    for (const answer of answers) {
      const item = items.find((candidate) => String(candidate.id) === answer.id);
      if (item === undefined) continue;
      const exclusive = new Set(
        (Array.isArray(item.options) ? item.options : [])
          .filter((option) => option.exclusive === true || option.none === true ||
            isExclusiveLabel(String(option.label ?? '')))
          .map((option) => String(option.label ?? '')),
      );
      if (exclusive.size === 0) continue;
      const pickedExclusive = answer.selected.some((value) => exclusive.has(value));
      const pickedOther = answer.selected.some((value) => !exclusive.has(value));
      if (pickedExclusive && pickedOther) {
        throw this.fail('err.conflictingSelection', 'CONFLICTING_SELECTION');
      }
    }
    // Nobody is awaiting the promise: the caller returned `pending` and went
    // idle. Wake it with the review id so the verdicts are not orphaned.
    const asker = pending.agent;
    const waiting = (Number(pending.waiters) || 0) > 0;
    pending.resolve(answers);
    if (asker !== null && asker !== undefined && !waiting) {
      this.deliverWake(asker, pending.id, 'submitted');
    }
    return { received: answers.length };
  }

  /** The user-shaped message that pulls the asking agent back to its review. */
  wakeMessage(id, kind = 'submitted') {
    return {
      id: 'br-wake-' + id + '-' + randomUUID().slice(0, 8),
      role: 'user',
      content: [{
        type: 'text',
        text: tr(this.locale, kind === 'skipped' ? 'panel.skipped' : 'panel.wake', { review_id: id }),
      }],
      source: { kind: 'user' },
    };
  }

  /**
   * Wake an idle agent with a plain follow-up: it opens a new turn. A disposed
   * agent swallows it (the driver returns once its lifetime signal is aborted).
   */
  wake(agent, id, kind = 'submitted') {
    try {
      agent.followup(this.wakeMessage(id, kind));
    } catch (error) {
      this.logger?.warn?.('dsh-batch-review: followup after settle failed: ' + String((error && error.message) || error));
    }
  }

  /**
   * Deliver a settled review to an agent that is not awaiting it.
   *
   * Idle: followup opens a new turn (A7).
   *
   * Running: a panel was waiting while the assistant kept going — the abnormal
   * case the readback exists for. Never cancel the agent's work (user ruling:
   * the fallback is an interjection, not an interrupt): steer the wake message
   * into the next-step inbox so the running turn sees it at its next step and
   * reads the verdicts. A cancelled step is not needed; the agent itself
   * decides when the current step ends.
   */
  deliverWake(asker, id, kind = 'submitted') {
    if (asker === null || asker === undefined) return;
    if (agentIdle(asker)) {
      if (typeof asker.followup === 'function') this.wake(asker, id, kind);
      return;
    }
    try {
      const message = this.wakeMessage(id, kind);
      if (typeof asker.steer === 'function') asker.steer(message);
      else if (typeof asker.followup === 'function') asker.followup(message);
    } catch (error) {
      this.logger?.warn?.('dsh-batch-review: steer after settle failed: ' + String((error && error.message) || error));
    }
  }

  /**
   * Settle the named active review without an answer.
   *
   * With no active review this is a no-op: `{ cancelled: false }`. Otherwise
   * `payload.id` must name the live review (a missing/stale id throws BAD_ID)
   * and the payload must carry its session when the review is pinned to one
   * (SESSION_MISMATCH), so a stale tab cannot settle another session's review.
   * The waiting promise is rejected with CANCELLED, or SKIPPED when
   * `payload.reason === 'skipped'`. A skip also wakes an idle asker (A7) because
   * no live waiter receives that rejection; a live waiter gets the error itself.
   *
   * @param {{ id?: string, session?: string, session_id?: string, reason?: string } | null | undefined} payload
   * @returns {{ cancelled: boolean }}
   */
  cancel(payload) {
    const active = this.activeReviews();
    if (active.length === 0) return { cancelled: false };
    // A tab still showing an older review must not cancel another session's or
    // a newer review; every caller names the review it is settling.
    const submittedId = payload !== null && typeof payload === 'object'
      ? (typeof payload.id === 'string' ? payload.id : '')
      : '';
    const pending = active.find((review) => review.id === submittedId);
    if (pending === undefined) {
      throw this.fail('err.reviewIdMismatch', 'BAD_ID');
    }
    if (!this.sessionMatches(pending, payload)) {
      throw this.fail('err.reviewSession', 'SESSION_MISMATCH', { review_id: pending.id });
    }
    const skipped = payload !== null && typeof payload === 'object' && payload.reason === 'skipped';
    const error = new Error(cancelReasonText(this.locale, skipped ? 'skipped' : 'cancelled'));
    error.code = skipped ? 'SKIPPED' : 'CANCELLED';
    // A skip carries no verdict, but a caller that already went idle must still
    // learn it happened instead of waiting on a review that no longer exists
    // (A7). A live waiter gets the rejection itself, exactly like submit.
    const asker = pending.agent;
    const waiting = (Number(pending.waiters) || 0) > 0;
    pending.reject(error);
    if (skipped && asker !== null && asker !== undefined && !waiting) {
      this.deliverWake(asker, pending.id, 'skipped');
    }
    return { cancelled: true };
  }

  /**
   * Tear the panel down when the plugin unloads.
   *
   * A waiting review must not outlive its plugin: the active review and every
   * queued one are settled with CANCELLED (clearing their timeout timers), and
   * the live slot, the queue and the settled-review cache are dropped, so
   * `GET /state` answers "no pending" and a later resume cannot collect an
   * answer from the unloaded mount.
   */
  dispose() {
    // Invalidate the generation first: the settle below (and its own promise
    // microtasks) must not re-populate the cache that this teardown clears.
    this.disposeEpoch += 1;
    const live = [];
    for (const bucket of this.buckets.values()) {
      if (bucket.current !== null) live.push(bucket.current);
      live.push(...bucket.queue);
      // Empty every bucket BEFORE rejecting: settle() calls promote(), and none
      // of these reviews may be promoted while the plugin is unloading.
      bucket.current = null;
      bucket.queue = [];
    }
    this.buckets = new Map();
    for (const review of live) review.reject(this.fail('err.panelAborted', 'CANCELLED'));
    // These keep the teardown idempotent and also cover already-settled records.
    this.lastReview = null;
    this.recentReviews = [];
    this.polled = false;
    this.lastPoll = 0;
  }

  /** Requests must carry the token this panel handed to the polling page. */
  authorized(request) {
    const headers = request?.headers ?? {};
    const raw = headers[TOKEN_HEADER] ?? headers.authorization;
    if (typeof raw !== 'string') return false;
    const value = (raw.startsWith('Bearer ') ? raw.slice(7) : raw).trim();
    return value !== '' && tokenEquals(value, this.token);
  }

  /** A POST may carry the token in its JSON body instead of a header. */
  bodyAuthorized(body) {
    return body !== null && typeof body === 'object' &&
      typeof body.token === 'string' && body.token !== '' && tokenEquals(body.token, this.token);
  }

  /** Live tunables for the Settings tab (a host without the bridge answers 404). */
  configState() {
    if (this.settings === null) {
      const error = this.fail('err.noEditableConfig');
      error.status = 404;
      throw error;
    }
    return {
      path: this.settings.path,
      defaults: { ...this.settings.defaults },
      limits: { ...this.settings.limits },
      config: { ...this.settings.config },
    };
  }

  /** Validate, persist and apply a partial config change. */
  saveConfig(patch) {
    if (this.settings === null) {
      const error = this.fail('err.noEditableConfig');
      error.status = 404;
      throw error;
    }
    const config = this.settings.save(patch ?? {});
    return { path: this.settings.path, config: { ...config } };
  }

  /** Route definitions for `ctx.webServer.register()`. */
  routes() {
    const exact = (method, path, handler) => ({
      kind: 'exact',
      path,
      handler: async (request, response) => {
        const refusal = requestRefusal(request);
        if (refusal !== null) {
          sendJson(response, 403, { ok: false, error: refusal });
          return;
        }
        const actual = String(request.method ?? 'GET').toUpperCase();
        if (actual !== method && !(method === 'GET' && actual === 'HEAD')) {
          sendJson(response, 405, { ok: false, error: 'use ' + method });
          return;
        }
        if (method === 'POST' && !this.authorized(request)) {
          sendJson(response, 403, { ok: false, error: 'missing or stale review token' });
          return;
        }
        let body = null;
        if (method === 'POST') {
          try {
            body = await readJsonBody(request, this.maxBodyBytes);
          } catch (error) {
            sendJson(response, error?.code === 'TOO_LARGE' ? 413 : 400, {
              ok: false,
              error: String(error?.message ?? error),
            });
            return;
          }
        }
        try {
          sendJson(response, 200, { ok: true, ...(await handler(request, body)) });
        } catch (error) {
          const status = Number.isInteger(error?.status) ? error.status : 400;
          sendJson(response, status, { ok: false, error: String(error?.message ?? error) });
        }
      },
    });

    return [
      exact('GET', ROUTE_BASE + '/state', async (request) => {
        // The settings page reads the token through this route without a panel
        // poll; that probe must not mark the panel mounted, or a review would be
        // routed to a surface that is not on screen. It also returns the token
        // alone: a probe has no business reading the pending review.
        if (isTokenProbe(request)) return { token: this.token };
        this.touch();
        this.learnLocale(request);
        return this.state(this.pollSession(request));
      }),
      exact('POST', ROUTE_BASE + '/submit', async (_request, body) => {
        this.requirePayloadId(body);
        return this.submit(body);
      }),
      exact('POST', ROUTE_BASE + '/cancel', async (_request, body) => {
        this.requirePayloadId(body);
        return this.cancel(body);
      }),
      exact('GET', ROUTE_BASE + '/health', async () => ({
        available: this.available(),
        polled: this.polled,
        timeout_ms: this.timeoutMs,
      })),
      // Settings → left-nav section: read the live tunables, write them to the
      // JSON file under the DSH home. One path, two methods on purpose — the
      // web server keys routes by path, so a second registration for the same
      // path would shadow the first and POST would land on the GET handler.
      {
        kind: 'exact',
        path: ROUTE_BASE + '/config',
        handler: async (request, response) => {
          const refusal = requestRefusal(request);
          if (refusal !== null) {
            sendJson(response, 403, { ok: false, error: refusal });
            return;
          }
          // The settings page reports its language the same way a panel poll does.
          this.learnLocale(request);
          const actual = String(request.method ?? 'GET').toUpperCase();
          if (actual === 'GET' || actual === 'HEAD') {
            // Both methods are token-gated: reading the tunables told a remote
            // caller where the settings file lives, and writing them could flip
            // allowExternalPersist without ever proving it was the panel page.
            if (!this.authorized(request)) {
              sendJson(response, 403, { ok: false, error: 'missing or stale review token' });
              return;
            }
            try {
              sendJson(response, 200, { ok: true, ...this.configState() });
            } catch (error) {
              sendJson(response, Number.isInteger(error?.status) ? error.status : 400, {
                ok: false,
                error: String(error?.message ?? error),
              });
            }
            return;
          }
          if (actual !== 'POST') {
            sendJson(response, 405, { ok: false, error: 'use GET or POST' });
            return;
          }
          let body = null;
          try {
            body = await readJsonBody(request, this.maxBodyBytes);
          } catch (error) {
            sendJson(response, error?.code === 'TOO_LARGE' ? 413 : 400, {
              ok: false,
              error: String(error?.message ?? error),
            });
            return;
          }
          if (!this.authorized(request) && !this.bodyAuthorized(body)) {
            sendJson(response, 403, { ok: false, error: 'missing or stale review token' });
            return;
          }
          try {
            sendJson(response, 200, { ok: true, ...this.saveConfig(body) });
          } catch (error) {
            sendJson(response, Number.isInteger(error?.status) ? error.status : 400, {
              ok: false,
              error: String(error?.message ?? error),
            });
          }
        },
      },
    ];
  }
}
