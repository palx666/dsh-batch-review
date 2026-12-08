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

test('hostConnection reads the service off the context', () => {
  const service = { requestRejection() {} };
  assert.equal(hostConnection(ctxWith(service)), service);
  assert.equal(hostConnection({}), undefined);
});

test('hostRejection returns the status the host fence answers', () => {
  assert.equal(hostRejection(ctxWith({ requestRejection: () => 403 }), {}), 403);
  assert.equal(hostRejection(ctxWith({ requestRejection: () => 401 }), {}), 401);
});

test('hostRejection admits when the service admits or is absent', () => {
  assert.equal(hostRejection(ctxWith({ requestRejection: () => undefined }), {}), undefined);
  assert.equal(hostRejection({}, {}), undefined);
  assert.equal(hostRejection(ctxWith({}), {}), undefined);
});

test('hostRejection ignores a non-numeric verdict', () => {
  assert.equal(hostRejection(ctxWith({ requestRejection: () => 'nope' }), {}), undefined);
});

test('hostRejection reads the admit shape when requestRejection is absent', () => {
  assert.equal(hostRejection(ctxWith({ admit: () => ({ rejection: 403 }) }), {}), 403);
  assert.equal(hostRejection(ctxWith({ admit: () => ({ rejection: 401 }) }), {}), 401);
  assert.equal(hostRejection(ctxWith({ admit: () => ({ peer: { id: 'p' } }) }), {}), undefined);
  assert.equal(hostRejection(ctxWith({ admit: () => null }), {}), undefined);
  assert.equal(hostRejection(ctxWith({ admit: () => ({}) }), {}), undefined);
});

test('hostRejection prefers requestRejection when both shapes exist', () => {
  const connection = {
    requestRejection: () => 401,
    admit: () => ({ rejection: 403 }),
  };
  assert.equal(hostRejection(ctxWith(connection), {}), 401);
});

test('hostRejection falls back when admit throws', () => {
  const ctx = ctxWith({
    admit() {
      throw new Error('boom');
    },
  });
  assert.equal(hostRejection(ctx, {}), undefined);
});

test('hostRejection falls back when the service throws', () => {
  const ctx = ctxWith({
    requestRejection() {
      throw new Error('boom');
    },
  });
  assert.equal(hostRejection(ctx, {}), undefined);
});

test('hostRejection tolerates a context whose service getter throws', () => {
  const ctx = {
    get connection() {
      throw new Error('no service');
    },
  };
  assert.equal(hostConnection(ctx), undefined);
  assert.equal(hostRejection(ctx, {}), undefined);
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

test('withHostAdmission keeps the registration shape', () => {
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

test('hostConnection reads the service through ctx.get', () => {
  const service = { requestRejection() {} };
  const ctx = { get: (name) => (name === 'connection' ? service : undefined) };
  assert.equal(hostConnection(ctx), service);
});

test('hostConnection reports absence when ctx.get finds nothing', () => {
  assert.equal(hostConnection({ get: () => undefined }), undefined);
});

test('hostConnection falls back to the property when ctx.get throws', () => {
  const service = { admit() {} };
  const ctx = {
    get() {
      throw new Error('cannot get property "connection" without inject');
    },
    connection: service,
  };
  assert.equal(hostConnection(ctx), service);
});

test('hostRejection drives the fence of a service reached through ctx.get', () => {
  const ctx = { get: () => ({ admit: () => ({ rejection: 401 }) }) };
  assert.equal(hostRejection(ctx, {}), 401);
});

test('hostRejection calls the plain instance behind the tracing proxy', () => {
  const plain = { admit: () => ({ rejection: 403 }) };
  const traceable = { [Symbol.for('cordis.original')]: plain, admit: () => ({ peer: {} }) };
  assert.equal(hostRejection({ get: () => traceable }, {}), 403);
});

test('hostRejection keeps a service that has no tracing original', () => {
  const service = { requestRejection: () => 401 };
  assert.equal(hostRejection({ get: () => service }, {}), 401);
});

test('hostRejection warns once when an existing service misbehaves', () => {
  const warnings = [];
  const ctx = {
    connection: {
      admit() {
        throw new Error('boom');
      },
    },
    logger: { warn: (line) => warnings.push(line) },
  };
  assert.equal(hostRejection(ctx, {}), undefined);
  assert.equal(hostRejection(ctx, {}), undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /admit threw/);
});

test('hostRejection warns when the service exposes neither shape', () => {
  const warnings = [];
  const ctx = { connection: {}, logger: { warn: (line) => warnings.push(line) } };
  assert.equal(hostRejection(ctx, {}), undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /neither requestRejection nor admit/);
});

test('hostRejection warns on a non-status requestRejection result', () => {
  const warnings = [];
  const ctx = {
    connection: { requestRejection: () => 'nope' },
    logger: { warn: (line) => warnings.push(line) },
  };
  assert.equal(hostRejection(ctx, {}), undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /requestRejection returned/);
});

test('hostRejection stays silent without a connection service', () => {
  const warnings = [];
  const ctx = { logger: { warn: (line) => warnings.push(line) } };
  assert.equal(hostRejection(ctx, {}), undefined);
  assert.equal(warnings.length, 0);
});

