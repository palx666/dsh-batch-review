/**
 * Host admission for the panel's HTTP surface.
 *
 * The host owns one shared fence for browser-facing routes (`connection`):
 * `requestRejection(request)` answers 403 for an untrusted Host/Origin pair and
 * 401 for a request without an authenticated browser peer. The panel's routes
 * are registered on `webServer`, which does not apply that fence itself until
 * 0.2.3 (there it defaults to `auth: 'required'` and fences every route, so
 * this wrapper is only a second layer), so every route asks the connection
 * service first and only then runs the panel's own loopback/Host/Origin guards
 * (`requestRefusal` in `lib/panel.js`).
 *
 * The service is optional: compositions older than the release that shipped the
 * shared fence have none, and the panel's own guards still apply there. A
 * missing, malformed or throwing service therefore falls back to those guards
 * instead of failing the route — the host fence is an extra layer, not a
 * replacement for the loopback check.
 */

const TRACEABLE_ORIGINAL = Symbol.for('cordis.original');

/** The composition's connection service, or undefined when the host has none. */
export function hostConnection(ctx) {
  // Cordis exposes a service through `ctx.get(name)`; reading `ctx.connection`
  // directly throws unless this plugin declared `connection` in its `inject`
  // list, which it cannot — the service is optional. `get` returns undefined
  // for a composition that never provided it, so this is the probe.
  try {
    if (typeof ctx?.get === 'function') {
      const service = ctx.get('connection');
      if (service !== undefined) return service;
    }
  } catch {
    /* a context whose getter itself throws: fall through to the property read */
  }
  try {
    return Reflect.get(ctx, 'connection');
  } catch {
    return undefined;
  }
}

/**
 * The plain service behind Cordis's tracing proxy, or the value itself when it
 * is already plain.
 *
 * `ctx.get()` hands out a proxy that rebinds a method's `this` to a context
 * shadow, so the service's own reads of its sibling services (`this.
 * authentication` in `admit`) resolve through the *caller's* fiber and throw
 * "cannot get property … without inject". A plugin cannot declare that optional
 * injection, and the throw would fail the fence open, so the call goes to the
 * plain instance where `this` is the service. The symbol is registered with
 * `Symbol.for`, so it is readable here; a host without it just passes the
 * service through.
 */
function plainService(service) {
  try {
    const original = service?.[TRACEABLE_ORIGINAL];
    return original === undefined ? service : original;
  } catch {
    return service;
  }
}

const WARNED = new WeakMap();

/**
 * Log one line per distinct problem per context. A missing service is the old
 * composition and stays silent; a service that exists but cannot answer is a
 * real regression and must leave a trace, or the fence could disappear without
 * anyone noticing. Logging itself must never change the verdict.
 */
function warnOnce(ctx, message) {
  try {
    if (ctx === null || (typeof ctx !== 'object' && typeof ctx !== 'function')) return;
    let seen = WARNED.get(ctx);
    if (seen === undefined) {
      seen = new Set();
      WARNED.set(ctx, seen);
    }
    if (seen.has(message)) return;
    seen.add(message);
    const logger = ctx.logger;
    if (typeof logger?.warn === 'function') logger.warn(message);
  } catch {
    /* a logger that throws must not break the fence */
  }
}

function shown(value) {
  try {
    return typeof value === 'string' ? JSON.stringify(value) : String(value);
  } catch {
    return 'an unprintable value';
  }
}

function reason(error) {
  try {
    return String(error?.message ?? error);
  } catch {
    return 'an unprintable error';
  }
}

/** How long the host fence may take to answer before it counts as absent. */
export const ADMISSION_TIMEOUT_MS = 5000;

const ADMISSION_TIMED_OUT = Symbol('admission timed out');

/**
 * Await a possibly-promise verdict, giving up after `ms`. A plain value passes
 * straight through so a synchronous host pays no timer and keeps no handle.
 */
async function awaitVerdict(value, ms) {
  let thenable = false;
  try {
    thenable = value !== null && (typeof value === 'object' || typeof value === 'function') &&
      typeof value.then === 'function';
  } catch {
    thenable = false;
  }
  if (!thenable) return value;
  let timer = null;
  try {
    return await Promise.race([
      Promise.resolve(value),
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(ADMISSION_TIMED_OUT), ms);
        if (typeof timer.unref === 'function') timer.unref();
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

/**
 * The status code the host's fence answers for this request, or undefined when
 * the request may proceed. Two shapes exist across host versions: 0.2.2 answers
 * `requestRejection(request)` with the status directly, while 0.2.3 dropped
 * that helper and answers `admit(request)` with `{ rejection }` or
 * `{ peer }`. Either shape may also be a promise: the verdict is awaited, so
 * an async host answer still guards the route instead of being mistaken for an
 * admission. A service that never answers within `timeoutMs` (5 s by default)
 * counts as absent — the panel's own loopback/Host/Origin guards still run and
 * a warning is logged once. A service exposing neither shape, or one that
 * throws, counts as absent as well.
 */
export async function hostRejection(ctx, request, timeoutMs = ADMISSION_TIMEOUT_MS) {
  const waitMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : ADMISSION_TIMEOUT_MS;
  const service = hostConnection(ctx);
  // No service at all: an older composition. The panel's own guards are the
  // only fence there, which the README states explicitly; stay silent.
  if (service === undefined) return undefined;
  const connection = plainService(service);
  if (typeof connection?.requestRejection === 'function') {
    try {
      const rejection = await awaitVerdict(connection.requestRejection(request), waitMs);
      if (rejection === ADMISSION_TIMED_OUT) {
        warnOnce(
          ctx,
          "dsh-batch-review: connection.requestRejection did not answer within " +
            waitMs +
            " ms; the panel's own loopback/Host/Origin guards still apply",
        );
        return undefined;
      }
      if (Number.isInteger(rejection)) return rejection;
      if (rejection !== undefined) {
        warnOnce(
          ctx,
          "dsh-batch-review: connection.requestRejection returned " +
            shown(rejection) +
            " instead of a status; the panel's own loopback/Host/Origin guards still apply",
        );
      }
      return undefined;
    } catch (error) {
      warnOnce(
        ctx,
        "dsh-batch-review: connection.requestRejection threw (" +
          reason(error) +
          "); the panel's own loopback/Host/Origin guards still apply",
      );
      return undefined;
    }
  }
  if (typeof connection?.admit === 'function') {
    try {
      const admission = await awaitVerdict(connection.admit(request), waitMs);
      if (admission === ADMISSION_TIMED_OUT) {
        warnOnce(
          ctx,
          "dsh-batch-review: connection.admit did not answer within " +
            waitMs +
            " ms; the panel's own loopback/Host/Origin guards still apply",
        );
        return undefined;
      }
      if (Number.isInteger(admission?.rejection)) return admission.rejection;
      // A { peer } object is an admission; null/undefined is a malformed service
      // and must not turn into a warning on every request.
      if (admission === null || admission === undefined) return undefined;
      if (typeof admission === 'object' && 'peer' in admission) return undefined;
      warnOnce(
        ctx,
        "dsh-batch-review: connection.admit returned " +
          shown(admission) +
          " (neither rejection nor peer); the panel's own loopback/Host/Origin guards still apply",
      );
      return undefined;
    } catch (error) {
      warnOnce(
        ctx,
        "dsh-batch-review: connection.admit threw (" +
          reason(error) +
          "); the panel's own loopback/Host/Origin guards still apply",
      );
      return undefined;
    }
  }
  warnOnce(
    ctx,
    "dsh-batch-review: the connection service exposes neither requestRejection nor admit; the panel's own loopback/Host/Origin guards still apply",
  );
  return undefined;
}

/**
 * Wrap one `webServer.register()` definition so the host fence runs before the
 * route handler. The definition's other fields (`kind`, `path`) pass through
 * unchanged, so the registration API sees the shape it expects.
 */
export function withHostAdmission(ctx, definition) {
  return {
    ...definition,
    handler: async (request, response) => {
      const rejection = await hostRejection(ctx, request);
      if (rejection !== undefined) {
        response.statusCode = rejection;
        response.end();
        return;
      }
      return definition.handler(request, response);
    },
  };
}
