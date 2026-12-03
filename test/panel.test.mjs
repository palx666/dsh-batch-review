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
  const { promise } = p.begin({ title: 'T', items: [] });
  const received = p.submit({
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
  const { promise } = p.begin({ title: 'T', items: [] });
  promise.catch(() => {});
  assert.throws(() => p.submit({ id: 'other', answers: [] }), /不匹配/);
  assert.ok(p.state().pending !== null, 'the review is still waiting');
  p.cancel({});
});

test('cancel ends the review with CANCELLED', async () => {
  const p = panel();
  const { promise } = p.begin({ title: 'T', items: [] });
  assert.deepEqual(p.cancel({ reason: 'dismissed' }), { cancelled: true });
  await assert.rejects(promise, (error) => error.code === 'CANCELLED');
  assert.equal(p.state().pending, null);
});

test('a second concurrent review is refused', () => {
  const p = panel();
  const { promise } = p.begin({ title: 'T', items: [] });
  promise.catch(() => {});
  assert.throws(() => p.begin({ title: 'U', items: [] }), (error) => error.code === 'BUSY');
  p.cancel({});
});

test('a resent review reuses the live one instead of BUSY', () => {
  const p = panel();
  const items = [{ id: 1, question: 'Q' }];
  const first = p.begin({ title: 'T', items });
  first.promise.catch(() => {});

  const again = p.begin({ title: 'T', items });

  assert.equal(again.id, first.id, 'the same review is handed back');
  assert.equal(p.state().pending.id, first.id);
  p.cancel({});
});

test('a genuinely different review is still refused with BUSY', () => {
  const p = panel();
  const first = p.begin({ title: 'T', items: [{ id: 1, question: 'Q' }] });
  first.promise.catch(() => {});
  assert.throws(
    () => p.begin({ title: 'T', items: [{ id: 2, question: 'R' }] }),
    (error) => error.code === 'BUSY',
  );
  p.cancel({});
});

test('a pending review is shown only to the session that asked for it', () => {
  const p = panel();
  const { id, promise } = p.begin({ title: 'T', items: [], sessionId: 'sess-a' });
  promise.catch(() => {});

  assert.equal(p.state('sess-a').pending.id, id);
  assert.equal(p.state('sess-a').pending.session_id, 'sess-a');
  // Another session — or another workspace, which is another session — sees nothing.
  assert.equal(p.state('sess-b').pending, null);
  // A poller that reports no session (an older client) still sees it.
  assert.equal(p.state(null).pending.id, id);
  p.cancel({});
});

test('a review started without a session id stays visible everywhere', () => {
  const p = panel();
  const { id, promise } = p.begin({ title: 'T', items: [] });
  promise.catch(() => {});
  assert.equal(p.state('sess-a').pending.id, id);
  assert.equal(p.state('sess-b').pending.id, id);
  p.cancel({});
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
  const { promise } = p.begin({ title: 'T', items: [] });
  const submit = p.routes().find((route) => route.path === ROUTE_BASE + '/submit');
  const response = fakeResponse();
  await submit.handler(
    fakePost({ host: '127.0.0.1:9', 'x-batch-review-token': 'current' }, '{"answers":[]}'),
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
  p.submit({ answers: [] });
  assert.deepEqual(await promise, { answers: [] });
});

test('a settled review stays queryable by id for a later resume', async () => {
  const p = panel({ timeoutMs: 5000 });
  const { id, promise } = p.begin({ title: 'T', items: [] });
  p.submit({ answers: [{ id: '1', selected: ['通过'] }] });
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

test('state carries the configured virtual threshold', () => {
  const p = new BatchReviewPanel({ timeoutMs: 50, unrefTimer: false, virtualThreshold: 42 });
  assert.equal(p.state().virtual_threshold, 42);
  assert.equal(new BatchReviewPanel({}).state().virtual_threshold, 500, 'default');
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
  const { promise } = p.begin({ title: 'T', items: [] });
  promise.catch(() => {});
  assert.throws(() => p.cancel({ id: 'other' }), /不匹配/);
  assert.ok(p.state().pending !== null, 'the review is still waiting');
  p.cancel({});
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
  const { promise } = p.begin({ title: 'T', items: [
    { id: '1', multiSelect: true, options: [
      { label: '打 tag' },
      { label: '都不做', exclusive: true },
    ] },
  ] });
  promise.catch(() => {});
  assert.throws(
    () => p.submit({ answers: [{ id: '1', selected: ['打 tag', '都不做'] }] }),
    (error) => error.code === 'CONFLICTING_SELECTION',
  );
  const received = p.submit({ answers: [{ id: '1', selected: ['都不做'] }] });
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
  p.cancel({});
});

test('every loopback spelling Node reports is accepted', async () => {
  for (const address of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    const p = panel({ token: 'tk' });
    const response = fakeResponse();
    await routeOf(p, '/state').handler(
      fakeRequest({ host: '127.0.0.1:9' }, { socket: loopbackSocket({ remoteAddress: address }) }),
      response,
    );
    assert.equal(response.status, 200, address);
  }
});

test('allowNonLoopback admits a NIC-bound server only by its own Host', async () => {
  const p = panel({ token: 'tk', allowNonLoopback: true });
  const state = routeOf(p, '/state');
  const bound = fakeResponse();
  await state.handler(fakeRequest({ host: '192.168.1.50:8080' }, {
    socket: loopbackSocket({ remoteAddress: '192.168.1.50', localAddress: '192.168.1.50' }),
  }), bound);
  assert.equal(bound.status, 200, 'the bound address is an accepted Host');

  const rebound = fakeResponse();
  await state.handler(fakeRequest({ host: 'evil.example:8080' }, {
    socket: loopbackSocket({ remoteAddress: '192.168.1.50', localAddress: '192.168.1.50' }),
  }), rebound);
  assert.equal(rebound.status, 403, 'a rebound Host is still refused');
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

test('the settings token probe reads the token without claiming the panel is mounted', async () => {
  const { p } = settingsPanel('tk');
  const response = fakeResponse();
  await routeOf(p, '/state').handler(
    fakeRequest({ host: '127.0.0.1:9' }, { url: ROUTE_BASE + '/state?probe=token' }),
    response,
  );
  assert.equal(response.status, 200);
  assert.equal(response.body.token, 'tk');
  assert.equal(p.known(), false, 'a settings probe is not a panel presence');
});

test('a review asked by another session cannot be submitted or cancelled from this one', () => {
  const p = panel({ timeoutMs: 5000 });
  const { promise } = p.begin({ title: 'T', items: [], sessionId: 'sess-a' });
  promise.catch(() => {});
  assert.throws(() => p.submit({ session: 'sess-b', answers: [] }),
    (error) => error.code === 'SESSION_MISMATCH');
  assert.throws(() => p.cancel({ session: 'sess-b' }),
    (error) => error.code === 'SESSION_MISMATCH');
  assert.ok(p.state('sess-a').pending !== null, 'the review is still waiting');
  p.cancel({ session: 'sess-a' });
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
  p.submit({ answers: [] });
  await second.promise;
  assert.notEqual(p.recent(second.id), null);
  p.dispose();
  assert.equal(p.recent(second.id), null);
});
