import test from 'node:test';
import assert from 'node:assert/strict';

import { hostConnection, hostRejection, withHostAdmission } from '../lib/admission.js';

function ctxWith(connection) {
  return connection === undefined ? {} : { connection };
}

function fakeResponse() {
  return {
    statusCode: 0,
    ended: false,
    end() {
      this.ended = true;
    },
  };
}

// lib/admission.js#awaitVerdict() unref()s its timeout. When that timer is the
// only handle an awaiting test has left, the Node 20/22 test runner concludes
// the event loop has drained and cancels the file. Keep one ref'd interval
// alive for that test and release it in a finally block (same as plugin.test).
function keepLoopAlive(intervalMs = 50) {
  const timer = setInterval(() => {}, intervalMs);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    clearInterval(timer);
  };
}

test('hostConnection reads the service off the context', async () => {
  const service = { requestRejection() {} };
  assert.equal(hostConnection(ctxWith(service)), service);
  assert.equal(hostConnection({}), undefined);
});

test('hostRejection returns the status the host fence answers', async () => {
  assert.equal(await hostRejection(ctxWith({ requestRejection: () => 403 }), {}), 403);
  assert.equal(await hostRejection(ctxWith({ requestRejection: () => 401 }), {}), 401);
});

test('hostRejection admits when the service admits or is absent', async () => {
  assert.equal(await hostRejection(ctxWith({ requestRejection: () => undefined }), {}), undefined);
  assert.equal(await hostRejection({}, {}), undefined);
  assert.equal(await hostRejection(ctxWith({}), {}), undefined);
});

test('hostRejection ignores a non-numeric verdict', async () => {
  assert.equal(await hostRejection(ctxWith({ requestRejection: () => 'nope' }), {}), undefined);
});

test('hostRejection reads the admit shape when requestRejection is absent', async () => {
  assert.equal(await hostRejection(ctxWith({ admit: () => ({ rejection: 403 }) }), {}), 403);
  assert.equal(await hostRejection(ctxWith({ admit: () => ({ rejection: 401 }) }), {}), 401);
  assert.equal(await hostRejection(ctxWith({ admit: () => ({ peer: { id: 'p' } }) }), {}), undefined);
  assert.equal(await hostRejection(ctxWith({ admit: () => null }), {}), undefined);
  assert.equal(await hostRejection(ctxWith({ admit: () => ({}) }), {}), undefined);
});

test('hostRejection prefers requestRejection when both shapes exist', async () => {
  const connection = {
    requestRejection: () => 401,
    admit: () => ({ rejection: 403 }),
  };
  assert.equal(await hostRejection(ctxWith(connection), {}), 401);
});

test('hostRejection falls back when admit throws', async () => {
  const ctx = ctxWith({
    admit() {
      throw new Error('boom');
    },
  });
  assert.equal(await hostRejection(ctx, {}), undefined);
});

test('hostRejection falls back when the service throws', async () => {
  const ctx = ctxWith({
    requestRejection() {
      throw new Error('boom');
    },
  });
  assert.equal(await hostRejection(ctx, {}), undefined);
});

test('hostRejection tolerates a context whose service getter throws', async () => {
  const ctx = {
    get connection() {
      throw new Error('no service');
    },
  };
  assert.equal(hostConnection(ctx), undefined);
  assert.equal(await hostRejection(ctx, {}), undefined);
});

test('withHostAdmission refuses before the route handler runs', async () => {
  let ran = false;
  const definition = {
    kind: 'exact',
    path: '/api/batch-review/state',
    handler: async () => {
      ran = true;
    },
  };
  const wrapped = withHostAdmission(ctxWith({ requestRejection: () => 403 }), definition);
  const response = fakeResponse();
  await wrapped.handler({}, response);
  assert.equal(response.statusCode, 403);
  assert.equal(response.ended, true);
  assert.equal(ran, false);
});

test('withHostAdmission keeps the registration shape', async () => {
  const definition = { kind: 'exact', path: '/api/batch-review/health', handler() {} };
  const wrapped = withHostAdmission({}, definition);
  assert.equal(wrapped.kind, 'exact');
  assert.equal(wrapped.path, '/api/batch-review/health');
  assert.notEqual(wrapped.handler, definition.handler);
});

test('withHostAdmission runs the route handler when the fence admits', async () => {
  let ran = 0;
  const wrapped = withHostAdmission(ctxWith({ requestRejection: () => undefined }), {
    kind: 'exact',
    path: '/x',
    handler: async () => {
      ran += 1;
    },
  });
  await wrapped.handler({}, fakeResponse());
  assert.equal(ran, 1);
});

test('withHostAdmission runs the route handler without a connection service', async () => {
  let ran = 0;
  const wrapped = withHostAdmission({}, {
    kind: 'exact',
    path: '/x',
    handler: async () => {
      ran += 1;
    },
  });
  await wrapped.handler({}, fakeResponse());
  assert.equal(ran, 1);
});

test('withHostAdmission forwards the handler result', async () => {
  const wrapped = withHostAdmission({}, {
    kind: 'exact',
    path: '/x',
    handler: async () => 'ok',
  });
  assert.equal(await wrapped.handler({}, fakeResponse()), 'ok');
});

test('hostConnection reads the service through ctx.get', async () => {
  const service = { requestRejection() {} };
  const ctx = { get: (name) => (name === 'connection' ? service : undefined) };
  assert.equal(hostConnection(ctx), service);
});

test('hostConnection reports absence when ctx.get finds nothing', async () => {
  assert.equal(hostConnection({ get: () => undefined }), undefined);
});

test('hostConnection falls back to the property when ctx.get throws', async () => {
  const service = { admit() {} };
  const ctx = {
    get() {
      throw new Error('cannot get property "connection" without inject');
    },
    connection: service,
  };
  assert.equal(hostConnection(ctx), service);
});

test('hostRejection drives the fence of a service reached through ctx.get', async () => {
  const ctx = { get: () => ({ admit: () => ({ rejection: 401 }) }) };
  assert.equal(await hostRejection(ctx, {}), 401);
});

test('hostRejection calls the plain instance behind the tracing proxy', async () => {
  const plain = { admit: () => ({ rejection: 403 }) };
  const traceable = { [Symbol.for('cordis.original')]: plain, admit: () => ({ peer: {} }) };
  assert.equal(await hostRejection({ get: () => traceable }, {}), 403);
});

test('hostRejection keeps a service that has no tracing original', async () => {
  const service = { requestRejection: () => 401 };
  assert.equal(await hostRejection({ get: () => service }, {}), 401);
});

test('hostRejection warns once when an existing service misbehaves', async () => {
  const warnings = [];
  const ctx = {
    connection: {
      admit() {
        throw new Error('boom');
      },
    },
    logger: { warn: (line) => warnings.push(line) },
  };
  assert.equal(await hostRejection(ctx, {}), undefined);
  assert.equal(await hostRejection(ctx, {}), undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /admit threw/);
});

test('hostRejection warns when the service exposes neither shape', async () => {
  const warnings = [];
  const ctx = { connection: {}, logger: { warn: (line) => warnings.push(line) } };
  assert.equal(await hostRejection(ctx, {}), undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /neither requestRejection nor admit/);
});

test('hostRejection warns on a non-status requestRejection result', async () => {
  const warnings = [];
  const ctx = {
    connection: { requestRejection: () => 'nope' },
    logger: { warn: (line) => warnings.push(line) },
  };
  assert.equal(await hostRejection(ctx, {}), undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /requestRejection returned/);
});

test('hostRejection stays silent without a connection service', async () => {
  const warnings = [];
  const ctx = { logger: { warn: (line) => warnings.push(line) } };
  assert.equal(await hostRejection(ctx, {}), undefined);
  assert.equal(warnings.length, 0);
});

test('hostRejection awaits an async requestRejection verdict', async () => {
  assert.equal(await hostRejection(ctxWith({ requestRejection: async () => 403 }), {}), 403);
  assert.equal(await hostRejection(ctxWith({ requestRejection: () => Promise.resolve(401) }), {}), 401);
});

test('hostRejection awaits an async admit verdict instead of treating the promise as an admission', async () => {
  assert.equal(await hostRejection(ctxWith({ admit: async () => ({ rejection: 403 }) }), {}), 403);
  assert.equal(await hostRejection(ctxWith({ admit: async () => ({ peer: { id: 'p' } }) }), {}), undefined);
});

test('hostRejection falls back when an async fence rejects', async () => {
  const ctx = ctxWith({ admit: async () => { throw new Error('boom'); } });
  assert.equal(await hostRejection(ctx, {}), undefined);
});

test('hostRejection fails open with one warning when the fence never answers', async () => {
  const warnings = [];
  const ctx = {
    connection: { admit: () => new Promise(() => {}) },
    logger: { warn: (line) => warnings.push(line) },
  };
  const release = keepLoopAlive();
  try {
    assert.equal(await hostRejection(ctx, {}, 20), undefined);
    assert.equal(await hostRejection(ctx, {}, 20), undefined);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /admit did not answer within 20 ms/);
  } finally {
    release();
  }
});

test('withHostAdmission waits for an async fence before running the route', async () => {
  let ran = false;
  const wrapped = withHostAdmission(ctxWith({ admit: async () => ({ rejection: 403 }) }), {
    kind: 'exact',
    path: '/x',
    handler: async () => {
      ran = true;
    },
  });
  const response = fakeResponse();
  await wrapped.handler({}, response);
  assert.equal(response.statusCode, 403);
  assert.equal(ran, false);
});
