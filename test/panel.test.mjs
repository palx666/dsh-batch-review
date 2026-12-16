import test from 'node:test';
import assert from 'node:assert/strict';

import { BatchReviewPanel, ROUTE_BASE } from '../lib/panel.js';

// `unrefTimer: false` keeps the wait timer holding the event loop open, so these
// tests no longer depend on something else keeping the process alive.
function panel(options = {}) {
  return new BatchReviewPanel({ timeoutMs: 50, unrefTimer: false, ...options });
}

function fakeResponse() {
  return {
    status: 0,
    body: null,
    writeHead(status) { this.status = status; },
    end(body) { this.body = JSON.parse(body); },
  };
}

/** The socket Node reports for a request that really came from this machine. */
function loopbackSocket(overrides = {}) {
  return { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1', ...overrides };
}

function fakeRequest(headers = {}, overrides = {}) {
  return {
    method: 'GET',
    headers,
    socket: loopbackSocket(),
    ...overrides,
  };
}

function fakePost(headers, payload = '{"answers":[]}', overrides = {}) {
  return {
    method: 'POST',
    headers,
    socket: loopbackSocket(),
    ...overrides,
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(payload, 'utf8');
    },
  };
}

test('a panel is unavailable until a client polls', () => {
  const p = panel();
  assert.equal(p.available(), false);
  p.touch();
  assert.equal(p.available(), true);
  assert.equal(p.available(Date.now() + 60_000), false, 'presence expires');
});

test('state exposes the waiting review and no resolver', () => {
  const p = panel();
  const items = [{ id: '1', question: 'a' }];
  const { id, promise } = p.begin({ title: 'T', items });
  promise.catch(() => {});

  const state = p.state();
  assert.equal(state.pending.id, id);
  assert.equal(state.pending.title, 'T');
  assert.deepEqual(state.pending.items, items);
  assert.equal('resolve' in state.pending, false);
});

test('submit settles the waiting review with the answers', async () => {
  const p = panel();
  const { id, promise } = p.begin({ title: 'T', items: [] });
  const received = p.submit({
    id,
    answers: [
      { id: '1', selected: ['通过'], custom: ' ok ' },
      { id: '2', selected: [] },
    ],
  });
  assert.deepEqual(received, { received: 2 });

  const answer = await promise;
  assert.deepEqual(answer.answers, [
    { id: '1', selected: ['通过'], custom: 'ok' },
    { id: '2', selected: [] },
  ]);
  assert.equal(p.state().pending, null);
});

test('submit rejects a mismatched review id', () => {
  const p = panel();
  const { id, promise } = p.begin({ title: 'T', items: [] });
  promise.catch(() => {});
  assert.throws(() => p.submit({ id: 'other', answers: [] }), /不匹配/);
  assert.ok(p.state().pending !== null, 'the review is still waiting');
  p.cancel({ id });
});

test('cancel ends the review with CANCELLED', async () => {
  const p = panel();
  const { id, promise } = p.begin({ title: 'T', items: [] });
  assert.deepEqual(p.cancel({ id, reason: 'dismissed' }), { cancelled: true });
  await assert.rejects(promise, (error) => error.code === 'CANCELLED');
  assert.equal(p.state().pending, null);
});

test('a second concurrent review is refused', () => {
  const p = panel();
  const { id, promise } = p.begin({ title: 'T', items: [] });
  promise.catch(() => {});
  assert.throws(() => p.begin({ title: 'U', items: [] }), (error) => error.code === 'BUSY');
  p.cancel({ id });
});

test('a resent review reuses the live one instead of BUSY', () => {
  const p = panel();
  const items = [{ id: 1, question: 'Q' }];
  const first = p.begin({ title: 'T', items });
  first.promise.catch(() => {});

  const again = p.begin({ title: 'T', items });

  assert.equal(again.id, first.id, 'the same review is handed back');
  assert.equal(p.state().pending.id, first.id);
  p.cancel({ id: first.id });
});

test('a genuinely different review is still refused with BUSY', () => {
  const p = panel();
  const first = p.begin({ title: 'T', items: [{ id: 1, question: 'Q' }] });
  first.promise.catch(() => {});
  assert.throws(
    () => p.begin({ title: 'T', items: [{ id: 2, question: 'R' }] }),
    (error) => error.code === 'BUSY',
  );
  p.cancel({ id: first.id });
});

test('a pending review is shown only to the session that asked for it', () => {
  const p = panel();
  const { id, promise } = p.begin({ title: 'T', items: [], sessionId: 'sess-a' });
  promise.catch(() => {});

  assert.equal(p.state('sess-a').pending.id, id);
  assert.equal(p.state('sess-a').pending.session_id, 'sess-a');
  // Another session — or another workspace, which is another session — sees nothing.
  assert.equal(p.state('sess-b').pending, null);
  // A poller that reports no session cannot prove it owns the review: it stays
  // hidden instead of being handed to every session.
  assert.equal(p.state(null).pending, null);
  assert.equal(p.state('').pending, null);
  assert.equal(p.state(undefined).pending, null);
  p.cancel({ id, session: 'sess-a' });
});

test('a review started without a session id stays visible everywhere', () => {
  const p = panel();
  const { id, promise } = p.begin({ title: 'T', items: [] });
  promise.catch(() => {});
  assert.equal(p.state('sess-a').pending.id, id);
  assert.equal(p.state('sess-b').pending.id, id);
  p.cancel({ id });
});

test('a resend only reuses the live review of the same session', () => {
  const p = panel();
  const items = [{ id: 1, question: 'Q' }];
  const live = p.begin({ title: 'T', items, sessionId: 'sess-a' });
  live.promise.catch(() => {});
  // A different session gets its own active review, never reuses A's record.
  const other = p.begin({ title: 'T', items, sessionId: 'sess-b' });
  other.promise.catch(() => {});
  assert.notEqual(other.id, live.id);
  // A caller that names no session is a separate bucket too and is not the owner.
  const loose = p.begin({ title: 'T', items });
  loose.promise.catch(() => {});
  assert.notEqual(loose.id, live.id);
  assert.notEqual(loose.id, other.id);
  assert.equal(p.begin({ title: 'T', items, sessionId: 'sess-a' }).id, live.id);
  p.cancel({ id: live.id, session: 'sess-a' });
  p.cancel({ id: other.id, session: 'sess-b' });
  p.cancel({ id: loose.id });

  // The reverse: a session-less review is not adopted by a session that names one.
  const q = panel();
  const loose2 = q.begin({ title: 'T', items });
  loose2.promise.catch(() => {});
  const pinned = q.begin({ title: 'T', items, sessionId: 'sess-a' });
  pinned.promise.catch(() => {});
  assert.notEqual(pinned.id, loose2.id);
  q.cancel({ id: loose2.id });
  q.cancel({ id: pinned.id, session: 'sess-a' });
});

test('submit for a session-pinned review needs the matching id and session', () => {
  const p = panel({ timeoutMs: 5000 });
  const { id, promise } = p.begin({ title: 'T', items: [], sessionId: 'sess-a' });
  promise.catch(() => {});

  assert.throws(() => p.submit({ answers: [] }), (error) => error.code === 'BAD_ID');
  assert.throws(() => p.submit({ id: 'br-other', session: 'sess-a', answers: [] }),
    (error) => error.code === 'BAD_ID');
  for (const session of [undefined, null, '', 7, ['sess-a']]) {
    const payload = { id, answers: [] };
    if (session !== undefined) payload.session = session;
    assert.throws(() => p.submit(payload), (error) => error.code === 'SESSION_MISMATCH',
      String(session));
  }
  assert.throws(() => p.submit({ id, session: 'sess-b', answers: [] }),
    (error) => error.code === 'SESSION_MISMATCH');
  assert.deepEqual(p.submit({ id, session: 'sess-a', answers: [] }), { received: 0 });
});

test('cancel for a session-pinned review needs the matching id and session', () => {
  const p = panel({ timeoutMs: 5000 });
  const { id, promise } = p.begin({ title: 'T', items: [], sessionId: 'sess-a' });
  promise.catch(() => {});

  assert.throws(() => p.cancel({}), (error) => error.code === 'BAD_ID');
  assert.throws(() => p.cancel({ id: 'br-other', session: 'sess-a' }),
    (error) => error.code === 'BAD_ID');
  assert.throws(() => p.cancel({ id }), (error) => error.code === 'SESSION_MISMATCH');
  assert.throws(() => p.cancel({ id, session: 'sess-b' }),
    (error) => error.code === 'SESSION_MISMATCH');
  assert.deepEqual(p.cancel({ id, session: 'sess-a' }), { cancelled: true });
  assert.equal(p.state('sess-a').pending, null);
});

test('a session-less review still requires an id to submit directly', () => {
  const p = panel({ timeoutMs: 5000 });
  const { id, promise } = p.begin({ title: 'T', items: [] });
  promise.catch(() => {});
  assert.throws(() => p.submit({ answers: [] }), (error) => error.code === 'BAD_ID');
  assert.ok(p.state().pending !== null, 'the review is still waiting');
  p.cancel({ id });
});

test('a session-less review still requires an id to cancel directly', () => {
  const p = panel({ timeoutMs: 5000 });
  const { id, promise } = p.begin({ title: 'T', items: [] });
  promise.catch(() => {});
  assert.throws(() => p.cancel({}), (error) => error.code === 'BAD_ID');
  assert.ok(p.state().pending !== null, 'the review is still waiting');
  p.cancel({ id });
});

test('a review without an answer times out', async () => {
  const p = panel();
  const { promise } = p.begin({ title: 'T', items: [] });
  await assert.rejects(promise, (error) => error.code === 'PANEL_TIMEOUT');
  assert.equal(p.state().pending, null);
});

test('routes expose state/submit/cancel/health/config', () => {
  const p = panel();
  const routes = p.routes();
  assert.deepEqual(
    routes.map((route) => route.kind + ' ' + route.path),
    [
      'exact ' + ROUTE_BASE + '/state',
      'exact ' + ROUTE_BASE + '/submit',
      'exact ' + ROUTE_BASE + '/cancel',
      'exact ' + ROUTE_BASE + '/health',
      'exact ' + ROUTE_BASE + '/config',
    ],
  );
});

test('a route handler refuses a cross-origin POST', async () => {
  const p = panel();
  const submit = p.routes().find((route) => route.path === ROUTE_BASE + '/submit');
  const response = fakeResponse();
  await submit.handler(
    {
      method: 'POST',
      headers: { origin: 'https://evil.example', host: '127.0.0.1:9' },
      socket: loopbackSocket(),
      [Symbol.asyncIterator]: async function* () {},
    },
    response,
  );
  assert.equal(response.status, 403);
  assert.equal(response.body.ok, false);
});

test('a POST without the token is refused', async () => {
  const p = panel();
  const submit = p.routes().find((route) => route.path === ROUTE_BASE + '/submit');
  const response = fakeResponse();
  await submit.handler(fakePost({ host: '127.0.0.1:9' }), response);
  assert.equal(response.status, 403);
  assert.match(response.body.error, /token/);
});

test('a POST with a stale token is refused', async () => {
  const p = panel({ token: 'current' });
  const submit = p.routes().find((route) => route.path === ROUTE_BASE + '/submit');
  const response = fakeResponse();
  await submit.handler(fakePost({ host: '127.0.0.1:9', 'x-batch-review-token': 'old' }), response);
  assert.equal(response.status, 403);
});

test('a same-origin POST with the token and no Origin is accepted', async () => {
  const p = panel({ token: 'current' });
  const { id, promise } = p.begin({ title: 'T', items: [] });
  const submit = p.routes().find((route) => route.path === ROUTE_BASE + '/submit');
  const response = fakeResponse();
  await submit.handler(
    fakePost(
      { host: '127.0.0.1:9', 'x-batch-review-token': 'current' },
      JSON.stringify({ id, answers: [] }),
    ),
    response,
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await promise, { answers: [] });
});

test('the state payload carries the submit token', () => {
  const p = panel({ token: 'abc' });
  assert.equal(p.state().token, 'abc');
  assert.equal(typeof panel().state().token, 'string');
  assert.ok(panel().state().token.length > 0, 'a random token is generated per panel');
});

test('aborting the tool call no longer destroys the waiting review', async () => {
  const p = panel({ timeoutMs: 5000 });
  const controller = new AbortController();
  const { id, promise } = p.begin({ title: 'T', items: [], signal: controller.signal });
  controller.abort();
  // The review outlives the aborted call on purpose: a short host execution
  // budget must not throw away what the user already typed. A later submit
  // still settles the same promise.
  assert.notEqual(p.peek(id), null, 'the review survives an aborted call');
  assert.equal(p.state().pending.id, id);
  p.submit({ id, answers: [] });
  assert.deepEqual(await promise, { answers: [] });
});

test('a settled review stays queryable by id for a later resume', async () => {
  const p = panel({ timeoutMs: 5000 });
  const { id, promise } = p.begin({ title: 'T', items: [] });
  p.submit({ id, answers: [{ id: '1', selected: ['通过'] }] });
  await promise;
  assert.deepEqual(p.recentAnswer(id), { answers: [{ id: '1', selected: ['通过'] }] });
  assert.equal(p.recent(id).settled, true);
  assert.equal(p.peek(id), null, 'a settled review is no longer pending');
  assert.equal(p.recentAnswer('missing'), null);
});

test('an already-aborted signal is refused before the review is queued', () => {
  const p = panel();
  const controller = new AbortController();
  controller.abort();
  assert.throws(
    () => p.begin({ title: 'T', items: [], signal: controller.signal }),
    (error) => error.code === 'CANCELLED',
  );
  assert.equal(p.state().pending, null);
});

test('state carries the configured virtual threshold and queue limit', () => {
  const p = new BatchReviewPanel({ timeoutMs: 50, unrefTimer: false, virtualThreshold: 42, maxQueue: 7 });
  assert.equal(p.state().virtual_threshold, 42);
  assert.equal(p.state().max_queue, 7, 'the client uses this for its per-tab draft budget');
  assert.equal(new BatchReviewPanel({}).state().virtual_threshold, 500, 'default');
  assert.equal(new BatchReviewPanel({}).state().max_queue, 10, 'the default queue limit is reported too');
});

test('the configured body cap is used instead of the module default', async () => {
  const p = new BatchReviewPanel({ timeoutMs: 50, unrefTimer: false, maxBodyBytes: 16, token: 'tk' });
  const route = p.routes().find((entry) => entry.path === ROUTE_BASE + '/submit');
  const chunks = [Buffer.from('{"id":"x","answers":[]}', 'utf8')];
  const request = {
    method: 'POST',
    headers: { 'x-batch-review-token': 'tk' },
    socket: loopbackSocket(),
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    },
  };
  const response = {
    status: 0,
    body: '',
    writeHead(status) { this.status = status; },
    end(body) { this.body = body; },
  };
  await route.handler(request, response);
  assert.equal(response.status, 413, 'a 22-byte body must exceed a 16-byte cap');
});

test('config route answers 404 when the host wired no settings bridge', async () => {
  const p = panel({ token: 'tk' });
  const route = p.routes().find((entry) => entry.path === ROUTE_BASE + '/config');
  const getResponse = fakeResponse();
  await route.handler(fakeRequest({ 'x-batch-review-token': 'tk' }), getResponse);
  assert.equal(getResponse.status, 404);

  const postResponse = fakeResponse();
  await route.handler(fakePost({ 'x-batch-review-token': 'tk' }, '{}'), postResponse);
  assert.equal(postResponse.status, 404);
});

test('the config route reads with GET and writes with POST on one path', async () => {
  const config = { panelThreshold: 3, maxItems: 50, allowExternalPersist: false };
  const saved = [];
  const p = panel({
    token: 'tk',
    settings: {
      path: 'C:/tmp/batch-review.json',
      defaults: { panelThreshold: 2 },
      limits: { panelThreshold: { min: 1, max: 100 } },
      config,
      save(patch) {
        saved.push(patch);
        return { ...config, ...patch };
      },
    },
  });

  const route = p.routes().find((entry) => entry.path === ROUTE_BASE + '/config');
  const getResponse = fakeResponse();
  await route.handler(fakeRequest({ 'x-batch-review-token': 'tk' }), getResponse);
  assert.equal(getResponse.status, 200);
  assert.equal(getResponse.body.path, 'C:/tmp/batch-review.json');
  assert.equal(getResponse.body.config.panelThreshold, 3);
  assert.deepEqual(getResponse.body.defaults, { panelThreshold: 2 });

  const postResponse = fakeResponse();
  await route.handler(fakePost({ 'x-batch-review-token': 'tk' }, JSON.stringify({ panelThreshold: 5 })), postResponse);
  assert.equal(postResponse.status, 200);
  assert.deepEqual(saved, [{ panelThreshold: 5 }]);
  assert.equal(postResponse.body.config.panelThreshold, 5);
});

test('the config route rejects a method it does not serve', async () => {
  const p = panel({
    token: 'tk',
    settings: { path: 'x', defaults: {}, limits: {}, config: {}, save: () => ({}) },
  });
  const route = p.routes().find((entry) => entry.path === ROUTE_BASE + '/config');
  const response = fakeResponse();
  await route.handler(fakeRequest({ 'x-batch-review-token': 'tk' }, { method: 'DELETE' }), response);
  assert.equal(response.status, 405);
});

test('cancel rejects a mismatched review id', () => {
  const p = panel();
  const { id, promise } = p.begin({ title: 'T', items: [] });
  promise.catch(() => {});
  assert.throws(() => p.cancel({ id: 'other' }), /不匹配/);
  assert.ok(p.state().pending !== null, 'the review is still waiting');
  p.cancel({ id });
});

test('a rebound Host is refused even when the Origin matches it', async () => {
  const p = panel({ token: 'current' });
  const submit = p.routes().find((route) => route.path === ROUTE_BASE + '/submit');
  const response = fakeResponse();
  await submit.handler(fakePost({
    host: 'evil.example:7860',
    origin: 'http://evil.example:7860',
    'x-batch-review-token': 'current',
  }, '{"answers":[]}'), response);
  assert.equal(response.status, 403, 'a non-loopback Host means the request is not the panel');
  assert.match(response.body.error, /cross-origin/);
});

test('the config route refuses a rebound Host too', async () => {
  const p = panel({
    settings: { path: 'x.json', defaults: {}, limits: {}, config: {}, save: () => ({}) },
  });
  const route = p.routes().find((r) => r.path === ROUTE_BASE + '/config');
  const response = fakeResponse();
  await route.handler({
    method: 'POST',
    headers: { host: 'evil.example:7860', origin: 'http://evil.example:7860', 'content-type': 'application/json' },
    socket: loopbackSocket(),
    [Symbol.asyncIterator]: async function* () { yield Buffer.from('{"maxItems":20}', 'utf8'); },
  }, response);
  assert.equal(response.status, 403);
});

test('known() survives presence expiry so a reloaded page can still be offered the review', () => {
  const p = panel();
  assert.equal(p.known(), false);
  p.touch();
  assert.equal(p.available(Date.now() + 60_000), false, 'presence window has passed');
  assert.equal(p.known(), true, 'the client is remembered');
});

test('begin honours a per-call timeout instead of the panel default', async () => {
  const p = panel({ timeoutMs: 5_000 });
  const { promise } = p.begin({ title: 'probe', items: [], timeoutMs: 20 });
  await assert.rejects(promise, (error) => error.code === 'PANEL_TIMEOUT');
});


test('a multi-select cannot submit an exclusive option together with another', () => {
  const p = panel({ timeoutMs: 5000 });
  const { id, promise } = p.begin({ title: 'T', items: [
    { id: '1', multiSelect: true, options: [
      { label: '打 tag' },
      { label: '都不做', exclusive: true },
    ] },
  ] });
  promise.catch(() => {});
  assert.throws(
    () => p.submit({ id, answers: [{ id: '1', selected: ['打 tag', '都不做'] }] }),
    (error) => error.code === 'CONFLICTING_SELECTION',
  );
  const received = p.submit({ id, answers: [{ id: '1', selected: ['都不做'] }] });
  assert.equal(received.received, 1);
});

function routeOf(p, suffix) {
  return p.routes().find((route) => route.path === ROUTE_BASE + suffix);
}

/** A panel with a settings bridge whose saves are recorded. */
function settingsPanel(token = 'tk') {
  const saved = [];
  const p = panel({
    token,
    settings: {
      path: 'C:/tmp/batch-review.json',
      defaults: { panelThreshold: 1 },
      limits: { panelThreshold: { min: 1, max: 100 } },
      config: { panelThreshold: 1, allowExternalPersist: false },
      save(patch) {
        saved.push(patch);
        return { ...patch };
      },
    },
  });
  return { p, saved };
}

test('a non-loopback peer is refused on every panel route, token or not', async () => {
  const { p } = settingsPanel('tk');
  const live = p.begin({ title: 'T', items: [] });
  live.promise.catch(() => {});
  // The report repro: remoteAddress=203.0.113.9, Host=127.0.0.1, no Origin.
  const remote = { socket: loopbackSocket({ remoteAddress: '203.0.113.9' }) };
  const headers = { host: '127.0.0.1:9', 'x-batch-review-token': 'tk' };

  const state = fakeResponse();
  await routeOf(p, '/state').handler(fakeRequest(headers, remote), state);
  assert.equal(state.status, 403, 'GET /state from a remote peer');
  assert.equal(state.body.token, undefined, 'the refusal leaks no token');

  const health = fakeResponse();
  await routeOf(p, '/health').handler(fakeRequest(headers, remote), health);
  assert.equal(health.status, 403);

  const submit = fakeResponse();
  await routeOf(p, '/submit').handler(fakePost(headers, '{"answers":[]}', remote), submit);
  assert.equal(submit.status, 403);

  const cancel = fakeResponse();
  await routeOf(p, '/cancel').handler(fakePost(headers, '{"reason":"skipped"}', remote), cancel);
  assert.equal(cancel.status, 403);

  const configGet = fakeResponse();
  await routeOf(p, '/config').handler(fakeRequest(headers, remote), configGet);
  assert.equal(configGet.status, 403);

  const configPost = fakeResponse();
  await routeOf(p, '/config').handler(fakePost(headers, '{"allowExternalPersist":true}', remote), configPost);
  assert.equal(configPost.status, 403);

  assert.equal(p.state().pending.id, live.id, 'a refused request settles nothing');
  p.cancel({ id: live.id });
});

test('every loopback peer address is accepted and everything else is refused', async () => {
  const accepted = [
    '127.0.0.1',
    '127.0.0.2',
    '127.255.255.254',
    '::1',
    '::FFFF:127.0.0.1',
    '::ffff:127.10.20.30',
    '0:0:0:0:0:0:0:1',
  ];
  for (const address of accepted) {
    const p = panel({ token: 'tk' });
    const response = fakeResponse();
    await routeOf(p, '/state').handler(
      fakeRequest({ host: '127.0.0.1:9' }, { socket: loopbackSocket({ remoteAddress: address }) }),
      response,
    );
    assert.equal(response.status, 200, address);
  }

  const refused = [
    '203.0.113.9',
    '0.0.0.0',
    '192.168.1.50',
    '::2',
    '127.0.0.999',
    'localhost',
    '',
    'not-an-ip',
  ];
  for (const address of refused) {
    const p = panel({ token: 'tk' });
    const response = fakeResponse();
    await routeOf(p, '/state').handler(
      fakeRequest({ host: '127.0.0.1:9' }, { socket: loopbackSocket({ remoteAddress: address }) }),
      response,
    );
    assert.equal(response.status, 403, address);
  }
});

test('Host accepts every loopback spelling and refuses anything else', async () => {
  const accepted = [
    '127.0.0.1:9',
    '127.0.0.2:9',
    '127.1:9', // the URL parser expands this to 127.0.0.1
    '[::1]:9',
    '[0:0:0:0:0:0:0:1]:9',
    '[::ffff:127.0.0.1]:9', // Node serialises it as [::ffff:7f00:1]
    'localhost:9',
  ];
  for (const host of accepted) {
    const p = panel({ token: 'tk' });
    const response = fakeResponse();
    await routeOf(p, '/state').handler(fakeRequest({ host }), response);
    assert.equal(response.status, 200, host);
  }

  const refused = ['evil.example:9', '0.0.0.0:9', '192.168.1.50:9', '[::ffff:192.168.1.50]:9'];
  for (const host of refused) {
    const p = panel({ token: 'tk' });
    const response = fakeResponse();
    await routeOf(p, '/state').handler(fakeRequest({ host }), response);
    assert.equal(response.status, 403, host);
  }
});

test('the panel ignores a leftover allowNonLoopback option and still refuses a NIC peer', async () => {
  const p = panel({ token: 'tk', allowNonLoopback: true });
  assert.equal('allowNonLoopback' in p, false, 'the opt-out is gone from the instance');
  const bound = fakeResponse();
  await routeOf(p, '/state').handler(fakeRequest({ host: '192.168.1.50:8080' }, {
    socket: loopbackSocket({ remoteAddress: '192.168.1.50', localAddress: '192.168.1.50' }),
  }), bound);
  assert.equal(bound.status, 403, 'there is no non-loopback opt-out any more');
});

test('the config route refuses GET and POST without the panel token', async () => {
  const { p, saved } = settingsPanel('tk');
  const config = routeOf(p, '/config');

  const get = fakeResponse();
  await config.handler(fakeRequest({ host: '127.0.0.1:9' }), get);
  assert.equal(get.status, 403);
  assert.match(get.body.error, /token/);

  const post = fakeResponse();
  await config.handler(fakePost({ host: '127.0.0.1:9' }, '{"allowExternalPersist":true}'), post);
  assert.equal(post.status, 403);
  assert.match(post.body.error, /token/);
  assert.deepEqual(saved, [], 'the refused POST never reached the settings bridge');
});

test('the config route accepts the panel token on GET and POST', async () => {
  const { p, saved } = settingsPanel('tk');
  const config = routeOf(p, '/config');

  const get = fakeResponse();
  await config.handler(fakeRequest({ host: '127.0.0.1:9', 'x-batch-review-token': 'tk' }), get);
  assert.equal(get.status, 200);
  assert.equal(get.body.config.allowExternalPersist, false);

  const post = fakeResponse();
  await config.handler(
    fakePost({ host: '127.0.0.1:9', 'x-batch-review-token': 'tk' }, '{"allowExternalPersist":true}'),
    post,
  );
  assert.equal(post.status, 200);
  assert.deepEqual(saved, [{ allowExternalPersist: true }]);

  // A POST may name the token in the body instead of a header.
  const viaBody = fakeResponse();
  await config.handler(fakePost({ host: '127.0.0.1:9' }, '{"token":"tk","panelThreshold":3}'), viaBody);
  assert.equal(viaBody.status, 200);
  assert.equal(saved.length, 2);
  assert.equal(saved[1].panelThreshold, 3);
});

test('the settings token probe returns only the token, never the pending review', async () => {
  const { p } = settingsPanel('tk');
  const live = p.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], sessionId: 'sess-a' });
  live.promise.catch(() => {});
  const response = fakeResponse();
  await routeOf(p, '/state').handler(
    fakeRequest({ host: '127.0.0.1:9' }, {
      url: ROUTE_BASE + '/state?probe=token&session=sess-a',
    }),
    response,
  );
  assert.equal(response.status, 200);
  assert.equal(response.body.token, 'tk');
  assert.equal('pending' in response.body, false, 'a probe never reads the review');
  assert.equal(p.known(), false, 'a settings probe is not a panel presence');
  p.cancel({ id: live.id, session: 'sess-a' });
});

test('health reports presence but never the pending review id', async () => {
  const p = panel({ token: 'tk', timeoutMs: 1234 });
  const live = p.begin({ title: 'T', items: [], sessionId: 'sess-a' });
  live.promise.catch(() => {});
  p.touch();
  const response = fakeResponse();
  await routeOf(p, '/health').handler(fakeRequest({ host: '127.0.0.1:9' }), response);
  assert.equal(response.status, 200);
  assert.equal(response.body.available, true);
  assert.equal(response.body.polled, true);
  assert.equal(response.body.timeout_ms, 1234);
  assert.equal('pending' in response.body, false, 'health must not leak the review id');
  p.cancel({ id: live.id, session: 'sess-a' });
});

test('the HTTP submit and cancel routes require the review id and session', async () => {
  const p = panel({ token: 'tk', timeoutMs: 5000 });
  const { id, promise } = p.begin({ title: 'T', items: [], sessionId: 'sess-a' });
  promise.catch(() => {});
  const tokenHeaders = { host: '127.0.0.1:9', 'x-batch-review-token': 'tk' };
  const post = async (suffix, body) => {
    const response = fakeResponse();
    await routeOf(p, suffix).handler(fakePost(tokenHeaders, JSON.stringify(body)), response);
    return response;
  };

  const missingId = await post('/submit', { session: 'sess-a', answers: [] });
  assert.equal(missingId.status, 400, 'a submit without an id is refused');
  assert.match(missingId.body.error, /id 不匹配/);
  for (const badId of [42, ['x'], null, {}]) {
    const response = await post('/submit', { id: badId, session: 'sess-a', answers: [] });
    assert.equal(response.status, 400, 'a non-string id is refused: ' + JSON.stringify(badId));
    assert.match(response.body.error, /id 不匹配/);
  }
  const missingSession = await post('/submit', { id, answers: [] });
  assert.equal(missingSession.status, 400);
  assert.match(missingSession.body.error, /另一个会话/);
  const cancelMissingId = await post('/cancel', { session: 'sess-a' });
  assert.equal(cancelMissingId.status, 400, 'a cancel without an id is refused');
  assert.equal(cancelMissingId.body.error, missingId.body.error);
  assert.ok(p.state('sess-a').pending !== null, 'refused requests settle nothing');

  const accepted = await post('/submit', { id, session: 'sess-a', answers: [] });
  assert.equal(accepted.status, 200);
  assert.deepEqual(await promise, { answers: [] });
});

test('the HTTP submit route requires an id even for a session-less review', async () => {
  const p = panel({ token: 'tk', timeoutMs: 5000 });
  const { id, promise } = p.begin({ title: 'T', items: [] });
  promise.catch(() => {});
  const response = fakeResponse();
  await routeOf(p, '/submit').handler(
    fakePost({ host: '127.0.0.1:9', 'x-batch-review-token': 'tk' }, '{"answers":[]}'),
    response,
  );
  assert.equal(response.status, 400);
  assert.match(response.body.error, /id 不匹配/);
  assert.ok(p.state().pending !== null, 'the review is still waiting');
  p.cancel({ id });
});

test('token comparison accepts only an exact match', () => {
  const p = panel({ token: 'abcdef' });
  assert.equal(p.authorized({ headers: { 'x-batch-review-token': 'abcdef' } }), true);
  assert.equal(p.authorized({ headers: { 'x-batch-review-token': 'abcde' } }), false);
  assert.equal(p.authorized({ headers: { 'x-batch-review-token': 'abcdeg' } }), false);
  assert.equal(p.authorized({ headers: { authorization: 'Bearer abcdef' } }), true);
  assert.equal(p.bodyAuthorized({ token: 'abcdef' }), true);
  assert.equal(p.bodyAuthorized({ token: 'abcdeg' }), false);
  assert.equal(p.bodyAuthorized({ token: 'abcde' }), false);
});

test('a review asked by another session cannot be submitted or cancelled from this one', () => {
  const p = panel({ timeoutMs: 5000 });
  const { id, promise } = p.begin({ title: 'T', items: [], sessionId: 'sess-a' });
  promise.catch(() => {});
  assert.throws(() => p.submit({ id, session: 'sess-b', answers: [] }),
    (error) => error.code === 'SESSION_MISMATCH');
  assert.throws(() => p.cancel({ id, session: 'sess-b' }),
    (error) => error.code === 'SESSION_MISMATCH');
  assert.ok(p.state('sess-a').pending !== null, 'the review is still waiting');
  p.cancel({ id, session: 'sess-a' });
});

test('timeoutMs 0 disarms the review timeout (unlimited wait)', async () => {
  const p = new BatchReviewPanel({ timeoutMs: 0, unrefTimer: false });
  const { id, review } = p.begin({ title: 'T', items: [{ id: '1' }] });
  review.promise.catch(() => {});
  assert.equal(review.timer, null, 'no timeout timer when the limit is unlimited');
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(review.settled, false, 'the review must not time out by itself');
  p.submit({ id, answers: [{ id: '1', selected: ['通过'] }] });
  await review.promise;
});

test('dispose cancels the waiting review, clears its timer and forgets the last review', async () => {
  const p = panel({ timeoutMs: 60_000 });
  const { promise, review } = p.begin({ title: 'T', items: [] });
  assert.notEqual(review.timer, null, 'the timeout timer is armed');

  p.dispose();
  await assert.rejects(promise, (error) => error.code === 'CANCELLED');
  assert.equal(review.timer, null, 'the timeout timer was cleared');
  assert.equal(p.state().pending, null, 'state reports no pending review');
  assert.equal(p.lastReview, null, 'the settled-review cache is dropped');
  const stateRoute = fakeResponse();
  await routeOf(p, '/state').handler(fakeRequest({ host: '127.0.0.1:9' }), stateRoute);
  assert.equal(stateRoute.status, 200, 'the state route still answers after dispose');
  assert.equal(stateRoute.body.pending, null, 'the state route reports no pending review');

  // A review that settled before the unload is dropped too.
  const second = p.begin({ title: 'U', items: [] });
  p.submit({ id: second.id, answers: [] });
  await second.promise;
  assert.notEqual(p.recent(second.id), null);
  p.dispose();
  assert.equal(p.recent(second.id), null);
});

test('a submit with nobody waiting wakes the asking agent', async () => {
  const p = panel();
  const woke = [];
  const agent = { followup: (message) => woke.push(message) };
  const started = p.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], agent });
  p.submit({ id: started.id, answers: [{ id: '1', selected: ['通过'] }] });
  assert.equal(woke.length, 1, 'the agent was woken once');
  const message = woke[0];
  assert.equal(message.role, 'user');
  assert.deepEqual(message.source, { kind: 'user' });
  assert.equal(message.content.length, 1);
  assert.equal(message.content[0].type, 'text');
  assert.match(message.content[0].text, new RegExp(started.id));
  assert.match(message.content[0].text, /batch_review/);
  assert.ok(message.id.startsWith('br-wake-'), 'unique message id');
  await started.promise;
});

test('a submit while a caller is still waiting does not wake the agent', async () => {
  const p = panel();
  const woke = [];
  const agent = { followup: (message) => woke.push(message) };
  const started = p.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], agent });
  started.review.waiters = 1;
  p.submit({ id: started.id, answers: [{ id: '1', selected: ['通过'] }] });
  assert.equal(woke.length, 0, 'the live caller collects the answer itself');
  await started.promise;
});

test('a failing followup does not break the submit', async () => {
  const warnings = [];
  const p = panel({ logger: { warn: (text) => warnings.push(text) } });
  const started = p.begin({
    title: 'T',
    items: [{ id: '1', question: 'Q' }],
    agent: { followup: () => { throw new Error('gone'); } },
  });
  assert.deepEqual(p.submit({ id: started.id, answers: [{ id: '1', selected: ['通过'] }] }), { received: 1 });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /followup/);
  await started.promise;
});

test('a skip with nobody waiting wakes the asking agent', async () => {
  const p = panel();
  const woke = [];
  const agent = { followup: (message) => woke.push(message) };
  const started = p.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], agent });
  started.promise.catch(() => {});
  assert.deepEqual(p.cancel({ id: started.id, reason: 'skipped' }), { cancelled: true });
  assert.equal(woke.length, 1, 'the agent learns the review was skipped');
  const message = woke[0];
  assert.equal(message.role, 'user');
  assert.deepEqual(message.source, { kind: 'user' });
  assert.match(message.content[0].text, new RegExp(started.id));
  assert.match(message.content[0].text, /跳过/);
  assert.ok(message.id.startsWith('br-wake-'), 'unique message id');
});

test('a skip while a caller is still waiting does not wake the agent', async () => {
  const p = panel();
  const woke = [];
  const agent = { followup: (message) => woke.push(message) };
  const started = p.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], agent });
  started.review.waiters = 1;
  p.cancel({ id: started.id, reason: 'skipped' });
  assert.equal(woke.length, 0, 'the live caller sees the rejection itself');
  await assert.rejects(started.promise, (error) => error.code === 'SKIPPED');
});

test('a plain cancel rejects with CANCELLED and never wakes', async () => {
  const p = panel();
  const woke = [];
  const agent = { followup: (message) => woke.push(message) };
  const started = p.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], agent });
  p.cancel({ id: started.id });
  assert.equal(woke.length, 0);
  await assert.rejects(started.promise, (error) => error.code === 'CANCELLED');
});

test('a resend whose detail wording changed still reuses the live review (BUG-011)', () => {
  const p = panel();
  const first = p.begin({ title: 'T', items: [
    { id: '1', question: 'Q', detail: '旧措辞' },
    { id: '2', question: 'R', detail: 'old' },
  ] });
  first.promise.catch(() => {});
  const again = p.begin({ title: 'T', items: [
    { id: '1', question: 'Q', detail: '新措辞' },
    { id: '2', question: 'R', detail: 'new' },
  ] });
  assert.equal(again.id, first.id, 'a reworded resend is the same review');
  // A changed title still counts as a different review and is refused with BUSY.
  assert.throws(
    () => p.begin({ title: 'T2', items: [{ id: '1', question: 'Q' }] }),
    (error) => error.code === 'BUSY',
  );
  p.cancel({ id: first.id });
});

test('a non-queueing same-session conflict names the holding review and its session (BUG-011)', () => {
  const p = panel();
  const live = p.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], sessionId: 'sess-a' });
  live.promise.catch(() => {});
  assert.throws(
    () => p.begin({ title: 'Other', items: [{ id: '2', question: 'R' }], sessionId: 'sess-a' }),
    (error) => error.code === 'BUSY' && error.review_id === live.id && error.session_id === 'sess-a',
  );
  p.cancel({ id: live.id, session: 'sess-a' });
});

test('recent() keeps every settled review of a same-session batch collectable (BUG-013, P0)', async () => {
  const p = panel();
  const settled = [];
  for (let index = 0; index < p.maxQueue + 1; index += 1) {
    const started = p.begin({ title: `T${index}`, items: [], sessionId: 'sess-batch' });
    p.submit({ id: started.id, session: 'sess-batch', answers: [{ id: '1', selected: [`v${index}`] }] });
    await started.promise;
    settled.push(started);
  }
  for (const started of settled) {
    assert.notEqual(p.recent(started.id), null, `${started.id} is still collectable`);
  }
  assert.deepEqual(p.recentAnswer(settled[0].id), { answers: [{ id: '1', selected: ['v0'] }] });
  assert.equal(p.lastReview.id, settled[settled.length - 1].id, 'lastReview still names the newest settlement');
});

test('the settled cache is bounded per session and does not evict another session batch (P0)', async () => {
  const p = panel({ maxQueue: 2 });
  const settled = [];
  for (const session of ['sess-a', 'sess-b']) {
    for (let index = 0; index < 3; index += 1) {
      const started = p.begin({ title: `${session}-${index}`, items: [], sessionId: session });
      p.submit({ id: started.id, session, answers: [{ id: '1', selected: ['ok'] }] });
      await started.promise;
      settled.push(started);
    }
  }
  for (const started of settled) {
    assert.notEqual(p.recent(started.id), null, `${started.id} survived the other session's settlements`);
  }
  const overflow = p.begin({ title: 'sess-a-overflow', items: [], sessionId: 'sess-a' });
  p.submit({ id: overflow.id, session: 'sess-a', answers: [{ id: '1', selected: ['ok'] }] });
  await overflow.promise;
  assert.equal(p.recent(settled[0].id), null, 'the oldest entry of the same session is still bounded');
  assert.notEqual(p.recent(settled[3].id), null, 'the other session keeps its own settled reviews');
});

test('the settled cache has a global LRU bound and releases the agent after settling (round13-3)', async () => {
  const p = panel({ maxQueue: 0 });
  const agent = { followup() {} };
  const first = p.begin({ title: 'first', items: [], sessionId: 'sess-first', agent });
  assert.equal(first.review.agent, agent);
  p.submit({ id: first.id, session: 'sess-first', answers: [] });
  await first.promise;
  assert.equal(first.review.agent, null, 'the settled record no longer retains the agent');
  const ids = [];
  for (let session = 0; session < 168; session += 1) {
    for (let index = 0; index < 3; index += 1) {
      const sid = `sess-cap-${session}`;
      const started = p.begin({ title: `cap-${session}-${index}`, items: [], sessionId: sid });
      p.submit({ id: started.id, session: sid, answers: [] });
      await started.promise;
      ids.push(started.id);
    }
  }
  assert.equal(p.recentReviews.length, 500, 'the settled cache is capped globally at 500 entries');
  assert.equal(p.recent(ids[0]), null, 'the oldest settlement is evicted at the global bound');
  assert.notEqual(p.recent(ids[ids.length - 1]), null, 'the newest settlement is still collectable');
  for (const id of ids.slice(-3)) assert.notEqual(p.recent(id), null, 'the latest session keeps its own batch');
});

test('a submit while the agent is still running steers a wake message into its next step, without cancel (BUG-014)', async () => {
  const p = panel();
  const calls = [];
  const agent = {
    status: 'running',
    cancel: () => calls.push(['cancel']),
    steer: (message) => calls.push(['steer', message]),
    followup: (message) => calls.push(['followup', message]),
  };
  const started = p.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], agent });
  p.submit({ id: started.id, answers: [{ id: '1', selected: ['通过'] }] });
  assert.equal(calls.length, 1, 'only an interjection is sent');
  assert.equal(calls[0][0], 'steer', 'the running turn receives a next-step interjection');
  assert.equal(calls[0][1].role, 'user');
  assert.match(calls[0][1].content[0].text, new RegExp(started.id));
  assert.match(calls[0][1].content[0].text, /batch_review/);
  assert.equal(calls.some((entry) => entry[0] === 'cancel'), false, 'the running work is never cancelled');
  assert.equal(calls.some((entry) => entry[0] === 'followup'), false, 'no stale next-turn followup is queued');
  await started.promise;
  // The answer is still in the recent ring for whoever resumes with the id.
  assert.deepEqual(p.recentAnswer(started.id), { answers: [{ id: '1', selected: ['通过'] }] });
});

test('a submit wakes an explicitly idle agent with followup, not steer (BUG-014)', async () => {
  const p = panel();
  const calls = [];
  const agent = {
    status: 'idle',
    cancel: () => calls.push(['cancel']),
    steer: (message) => calls.push(['steer', message]),
    followup: (message) => calls.push(['followup', message]),
  };
  const started = p.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], agent });
  p.submit({ id: started.id, answers: [{ id: '1', selected: ['通过'] }] });
  assert.equal(calls.length, 1, 'an idle agent is woken once');
  assert.equal(calls[0][0], 'followup');
  await started.promise;
});
test('A4 different sessions each get their own active review instead of queueing behind each other', async () => {
  const p = panel({ timeoutMs: 5000 });
  const a = p.begin({ title: 'A', items: [{ id: '1', question: 'QA' }], sessionId: 'sess-a' });
  const b = p.begin({
    title: 'B',
    items: [{ id: '1', question: 'QB' }, { id: '2', question: 'QB2' }],
    sessionId: 'sess-b',
    queue: true,
  });
  assert.notEqual(a.id, b.id);
  const sa = p.state('sess-a');
  assert.equal(sa.pending.id, a.id);
  assert.deepEqual(sa.waiting, [{ review_id: b.id, session_id: 'sess-b', title: 'B', count: 2, queued: false, ahead: 0, created_at: new Date(b.review.createdAt).toISOString(), created_seq: b.review.createdSeq }]);
  assert.deepEqual(sa.queued, []);
  const sb = p.state('sess-b');
  assert.equal(sb.pending.id, b.id, 'another session pops up normally instead of waiting behind A');
  assert.deepEqual(sb.waiting, [{ review_id: a.id, session_id: 'sess-a', title: 'A', count: 1, queued: false, ahead: 0, created_at: new Date(a.review.createdAt).toISOString(), created_seq: a.review.createdSeq }]);
  assert.deepEqual(sb.queued, []);
  assert.equal(p.activeReviews().length, 2);
  p.submit({ id: a.id, session: 'sess-a', answers: [{ id: '1', selected: ['通过'] }] });
  await a.promise;
  assert.equal(p.state('sess-b').pending.id, b.id, 'settling one session leaves the other panel intact');
  assert.equal(p.state('sess-a').pending, null);
  p.submit({ id: b.id, session: 'sess-b', answers: [{ id: '1', selected: ['通过'] }] });
  await b.promise;
});

test('A4 reviews from the same session queue FIFO behind that session\'s active review', async () => {
  const p = panel({ timeoutMs: 5000 });
  const a = p.begin({ title: 'A', items: [{ id: '1', question: 'QA' }], sessionId: 'sess-a' });
  const resendA = p.begin({ title: 'A', items: [{ id: '1', question: 'QA' }], sessionId: 'sess-a', queue: true });
  assert.equal(resendA.id, a.id, 'an identical resend still reuses the live review');
  const b = p.begin({ title: 'B', items: [{ id: '1', question: 'QB' }], sessionId: 'sess-a', queue: true });
  const c = p.begin({ title: 'C', items: [{ id: '1', question: 'QC' }], sessionId: 'sess-a', queue: true });
  assert.equal(p.state('sess-a').pending.id, a.id);
  assert.deepEqual(p.state('sess-a').queued.map((entry) => entry.title), ['B', 'C']);
  assert.equal(p.state('sess-a').queued[0].ahead, 1);
  assert.deepEqual(p.queueInfo(a.id), { queued: false, ahead: 0 });
  assert.deepEqual(p.queueInfo(b.id), { queued: true, ahead: 1 });
  assert.deepEqual(p.queueInfo(c.id), { queued: true, ahead: 2 });
  assert.equal(p.queueInfo('br-missing'), null);
  assert.equal(p.peek(b.id), b.review, 'a queued review is resumable by id');
  p.submit({ id: a.id, session: 'sess-a', answers: [{ id: '1', selected: ['通过'] }] });
  await a.promise;
  assert.equal(p.state('sess-a').pending.id, b.id, 'B takes the same-session slot immediately');
  assert.deepEqual(p.state('sess-a').queued.map((entry) => entry.title), ['C']);
  assert.deepEqual(p.queueInfo(b.id), { queued: false, ahead: 0 });
  assert.deepEqual(p.queueInfo(c.id), { queued: true, ahead: 1 });
  p.submit({ id: b.id, session: 'sess-a', answers: [{ id: '1', selected: ['通过'] }] });
  await b.promise;
  assert.equal(p.state('sess-a').pending.id, c.id);
  p.submit({ id: c.id, session: 'sess-a', answers: [{ id: '1', selected: ['通过'] }] });
  await c.promise;
});

test('A4 an identical resend of a queued review reuses it instead of queueing twice', () => {
  const p = panel({ timeoutMs: 5000 });
  const a = p.begin({ title: 'A', items: [{ id: '1', question: 'QA' }], sessionId: 'sess-a' });
  const b = p.begin({ title: 'B', items: [{ id: '1', question: 'QB' }], sessionId: 'sess-a', queue: true });
  a.promise.catch(() => {});
  b.promise.catch(() => {});
  const again = p.begin({ title: 'B', items: [{ id: '1', question: 'QB' }], sessionId: 'sess-a', queue: true });
  assert.equal(again.id, b.id);
  assert.equal(p.state('sess-a').queued.length, 1);
  p.cancel({ id: a.id, session: 'sess-a' });
  p.cancel({ id: b.id, session: 'sess-a' });
});

test('A4 a same-session queue is bounded; a full queue throws a queue_full BUSY', async () => {
  const limited = panel({ timeoutMs: 5000, maxQueue: 1 });
  const a = limited.begin({ title: 'A', items: [{ id: '1', question: 'QA' }], sessionId: 'sess-a' });
  const b = limited.begin({ title: 'B', items: [{ id: '1', question: 'QB' }], sessionId: 'sess-a', queue: true });
  a.promise.catch(() => {});
  b.promise.catch(() => {});
  assert.throws(
    () => limited.begin({ title: 'C', items: [{ id: '1', question: 'QC' }], sessionId: 'sess-a', queue: true }),
    (error) => error.code === 'BUSY' && error.review_id === a.id && error.queue_full === true,
  );
  const other = limited.begin({ title: 'D', items: [{ id: '1', question: 'QD' }], sessionId: 'sess-d', queue: true });
  other.promise.catch(() => {});
  assert.equal(limited.state('sess-d').pending.id, other.id, 'another session is not blocked by sess-a queue');
  limited.cancel({ id: a.id, session: 'sess-a' });
  limited.cancel({ id: b.id, session: 'sess-a' });
  limited.cancel({ id: other.id, session: 'sess-d' });
});

test('A4 a queued review keeps its own wait window and leaves the queue on timeout', async () => {
  const p = panel({ timeoutMs: 5000 });
  const a = p.begin({ title: 'A', items: [{ id: '1', question: 'QA' }], sessionId: 'sess-a' });
  const b = p.begin({ title: 'B', items: [{ id: '1', question: 'QB' }], sessionId: 'sess-a', queue: true, timeoutMs: 25 });
  a.promise.catch(() => {});
  await assert.rejects(b.promise, (error) => error.code === 'PANEL_TIMEOUT');
  assert.equal(p.peek(a.id), a.review, 'the active review is unaffected');
  assert.deepEqual(p.state('sess-a').queued, [], 'the timed-out review left the queue');
  p.cancel({ id: a.id, session: 'sess-a' });
});

test('A4 dispose cancels every active review and every queued one', async () => {
  const p = panel({ timeoutMs: 5000 });
  const a = p.begin({ title: 'A', items: [], sessionId: 'sess-a' });
  const b = p.begin({ title: 'B', items: [], sessionId: 'sess-a', queue: true });
  const c = p.begin({ title: 'C', items: [], sessionId: 'sess-b' });
  p.dispose();
  const results = await Promise.allSettled([a.promise, b.promise, c.promise]);
  assert.deepEqual(results.map((result) => result.status), ['rejected', 'rejected', 'rejected']);
  assert.deepEqual(results.map((result) => result.reason.code), ['CANCELLED', 'CANCELLED', 'CANCELLED']);
  assert.deepEqual(p.activeReviews(), []);
  assert.deepEqual(p.state('sess-a').queued, []);
  assert.equal(p.state('sess-b').pending, null);
});
test('A4 queueCapacity tells how many new reviews a session can still accept', () => {
  const p = panel({ timeoutMs: 5000, maxQueue: 2 });
  assert.equal(p.queueCapacity('sess-a'), 3, 'one active slot plus the two queue slots');
  const a = p.begin({ title: 'A', items: [], sessionId: 'sess-a' });
  const b = p.begin({ title: 'B', items: [], sessionId: 'sess-a', queue: true });
  const c = p.begin({ title: 'C', items: [], sessionId: 'sess-a', queue: true });
  a.promise.catch(() => {});
  b.promise.catch(() => {});
  c.promise.catch(() => {});
  assert.equal(p.queueCapacity('sess-a'), 0);
  assert.equal(p.queueCapacity('sess-b'), 3, 'another session has its own slots');
  p.cancel({ id: a.id, session: 'sess-a' });
  assert.equal(p.queueCapacity('sess-a'), 1);
  p.cancel({ id: b.id, session: 'sess-a' });
  p.cancel({ id: c.id, session: 'sess-a' });
});

test('a skip while the agent is still running steers the skipped notice, without cancel (BUG-014)', async () => {
  const p = panel();
  const calls = [];
  const agent = {
    status: 'running',
    cancel: () => calls.push(['cancel']),
    steer: (message) => calls.push(['steer', message]),
    followup: (message) => calls.push(['followup', message]),
  };
  const started = p.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], agent });
  started.promise.catch(() => {});
  p.cancel({ id: started.id, reason: 'skipped' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'steer');
  assert.match(calls[0][1].content[0].text, new RegExp(started.id));
  assert.match(calls[0][1].content[0].text, /跳过/);
  assert.equal(calls.some((entry) => entry[0] === 'cancel'), false, 'a skip never cancels the running work');
  assert.equal(p.recent(started.id).error.code, 'SKIPPED');
});

test('a submit with a live waiter resolves it directly and sends no interjection (BUG-014)', async () => {
  const p = panel();
  const calls = [];
  const agent = {
    status: 'running',
    cancel: () => calls.push(['cancel']),
    steer: () => calls.push(['steer']),
    followup: () => calls.push(['followup']),
  };
  const started = p.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], agent });
  started.review.waiters = 1;
  p.submit({ id: started.id, answers: [{ id: '1', selected: ['通过'] }] });
  assert.equal(calls.length, 0, 'the awaiting caller receives the answer itself');
  await started.promise;
});

test('A4 polish: state notices expose a monotonic created_seq for same-millisecond reviews', () => {
  const p = panel({ timeoutMs: 5000 });
  const a = p.begin({ title: 'A', items: [{ id: '1', question: 'QA' }], sessionId: 'sess-seq' });
  const b = p.begin({ title: 'B', items: [{ id: '1', question: 'QB' }], sessionId: 'sess-seq', queue: true });
  const c = p.begin({ title: 'C', items: [{ id: '1', question: 'QC' }], sessionId: 'sess-seq', queue: true });
  a.promise.catch(() => {});
  b.promise.catch(() => {});
  c.promise.catch(() => {});
  try {
    assert.ok(a.review.createdSeq < b.review.createdSeq && b.review.createdSeq < c.review.createdSeq);
    const queued = p.state('sess-seq').queued;
    assert.deepEqual(queued.map((entry) => entry.title), ['B', 'C']);
    assert.deepEqual(queued.map((entry) => entry.created_seq), [b.review.createdSeq, c.review.createdSeq]);
    assert.equal(queued[0].created_at, new Date(b.review.createdAt).toISOString());
  } finally {
    p.cancel({ id: a.id, session: 'sess-seq' });
    p.cancel({ id: b.id, session: 'sess-seq' });
    p.cancel({ id: c.id, session: 'sess-seq' });
  }
});

test('BUG-016 state notices expose the stable review_id across queue promotion', async () => {
  const p = panel({ timeoutMs: 5000 });
  const a = p.begin({ title: 'A', items: [{ id: '1', question: 'QA' }], sessionId: 'sess-a' });
  const b = p.begin({ title: 'B', items: [{ id: '1', question: 'QB' }], sessionId: 'sess-a', queue: true });
  b.promise.catch(() => {});
  try {
    assert.equal(p.state('sess-a').queued[0].review_id, b.id, 'own queue notices carry their review id');
    const waiting = p.state('sess-b').waiting;
    assert.deepEqual(waiting.map((entry) => entry.review_id), [a.id, b.id]);
    const before = waiting.find((entry) => entry.review_id === b.id);
    assert.equal(before.queued, true);
    p.submit({ id: a.id, session: 'sess-a', answers: [{ id: '1', selected: ['通过'] }] });
    await a.promise;
    const after = p.state('sess-b').waiting.find((entry) => entry.review_id === b.id);
    assert.equal(after.queued, false, 'the queued review was promoted');
    assert.equal(after.review_id, before.review_id, 'promotion changes position, not identity');
  } finally {
    p.cancel({ id: b.id, session: 'sess-a' });
  }
});
