import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { apply } from '../index.js';
import { liveWaitMs, makeBatchReviewTool } from '../lib/tool.js';
import { BatchReviewPanel } from '../lib/panel.js';
import { skillProvider, SKILL_NAME } from '../lib/skill.js';

// `apply()` reads the user's settings file under $DSH_HOME. Point it at an empty
// temp home for the whole file, otherwise a real setting (e.g. a saved
// allowExternalPersist: false) silently overrides what a test passes in.
let isolatedHome = null;
before(async () => {
  isolatedHome = await mkdtemp(path.join(tmpdir(), 'dsh-batch-review-home-'));
  process.env.DSH_HOME = isolatedHome;
});
after(async () => {
  delete process.env.DSH_HOME;
  if (isolatedHome !== null) await rm(isolatedHome, { recursive: true, force: true });
});

function makeCtx(ask) {
  const registered = { tool: null, provider: null };
  return {
    registered,
    effect(fn) {
      return fn();
    },
    tools: {
      register(tool) {
        registered.tool = tool;
        return () => {};
      },
    },
    skills: {
      registerProvider(factory) {
        registered.provider = factory();
        return () => {};
      },
    },
    userQuestions: { ask },
    logger: { warn() {} },
  };
}

const exec = { agent: {}, signal: new AbortController().signal };

// Test-only keep-alive for the tests that await a review the panel never settles.
//
// lib/tool.js#waitSlice() deliberately unref()s its slice timer: in a real host a
// pending review must never keep the process alive on its own. Inside
// `node --test` that leaves the test process holding no ref'd handle while it
// awaits a pending review, so Node 20/22's runner concludes the event loop has
// drained and cancels the whole file ("Promise resolution is still pending but
// the event loop has already resolved"). The interval below is the test
// process's own ref'd handle; each waiting test releases it in a finally block.
function keepLoopAlive(intervalMs = 50) {
  const timer = setInterval(() => {}, intervalMs);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    clearInterval(timer);
  };
}

test('apply registers the batch_review tool and the bundled skill provider', () => {
  const ctx = makeCtx(async () => ({ answers: [] }));
  apply(ctx);

  assert.equal(ctx.registered.tool.name, 'batch_review');
  assert.equal(typeof ctx.registered.tool.output.render, 'function');
  // Neither field is required: a first call needs items, a resumed call needs
  // review_id only, and the tool states that contract itself.
  assert.deepEqual(ctx.registered.tool.parameters.required, []);
  assert.equal(typeof ctx.registered.tool.parameters.properties.review_id.type, 'string');
  assert.equal(ctx.registered.tool.parameters.properties.wait_ms.type, 'number');
  assert.equal('mode' in ctx.registered.tool.parameters.properties, false);

  assert.equal(ctx.registered.provider.name, 'batch-review');
  assert.equal(typeof ctx.registered.provider.list, 'function', 'the provider exposes an async list()');
});

test('execute folds the host answer into a structured result', async () => {
  const ctx = makeCtx(async (request) => {
    assert.deepEqual(request.questions.map((q) => q.id), ['1', '2']);
    return { answers: [{ id: '1', selected: ['通过'] }, { id: '2', selected: [], custom: '备注' }] };
  });
  apply(ctx);

  const result = await ctx.registered.tool.execute(
    { title: '验收', items: [{ id: 1, type: 'confirm', op: 'a' }, { id: 2, type: 'text', label: 'b' }] },
    exec,
  );

  assert.equal(result.cancelled, false);
  assert.equal(result.summary.total, 2);
  assert.equal(result.summary.filled, 2);
  assert.equal(result.items[1].note, '备注');
  assert.match(result.report_text, /【批阅】验收/);
});

test('execute turns an aborted ask into a cancelled result, not an exception', async () => {
  const ctx = makeCtx(async () => {
    const error = new Error('aborted');
    error.code = 'ASK_ABORTED';
    throw error;
  });
  apply(ctx);

  const result = await ctx.registered.tool.execute(
    { title: '验收', items: [{ id: 1, type: 'confirm', op: 'a' }] },
    exec,
  );

  assert.equal(result.cancelled, true);
  assert.deepEqual(result.items, []);
  assert.match(result.report_text, /未获得答复/);
});

test('execute preserves the host error code on other failures', async () => {
  const ctx = makeCtx(async () => {
    const error = new Error('delegated');
    error.code = 'DELEGATED_CALLER';
    throw error;
  });
  apply(ctx);

  await assert.rejects(
    () => ctx.registered.tool.execute({ items: [{ id: 1, type: 'confirm' }] }, exec),
    (error) => {
      assert.equal(error.code, 'DELEGATED_CALLER');
      assert.match(error.message, /DELEGATED_CALLER/);
      return true;
    },
  );
});

test('execute rejects an empty or duplicate item list before asking', async () => {
  let asked = false;
  const ctx = makeCtx(async () => {
    asked = true;
    return { answers: [] };
  });
  apply(ctx);

  await assert.rejects(() => ctx.registered.tool.execute({ items: [] }, exec), /items 不能为空/);
  await assert.rejects(
    () => ctx.registered.tool.execute({ items: [{ id: 1 }, { id: 1 }] }, exec),
    /不能重复/,
  );
  assert.equal(asked, false, 'validation must happen before the user is asked');
});

test('execute persists the result when persist is set', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), '.tmp-persist-'));
  const target = path.join(dir, 'nested', 'result.json');
  try {
    const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
    apply(ctx);

    const result = await ctx.registered.tool.execute(
      { title: 'persist', persist: target, items: [{ id: 1, type: 'confirm' }] },
      exec,
    );

    assert.equal(result.persisted, target);
    const saved = JSON.parse(await readFile(target, 'utf8'));
    assert.equal(saved.summary.total, 1);
    assert.equal(saved.items[0].verdict, '通过');
    assert.ok(saved.answered_at, 'persisted payload records when it was answered');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('A36 a settled receipt takes answered_at once and shares it with the persisted payload', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), '.tmp-a36-persist-'));
  const target = path.join(dir, 'result.json');
  const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
  apply(ctx);
  const original = Date.prototype.toISOString;
  let reads = 0;
  Date.prototype.toISOString = function () {
    reads += 1;
    return `2026-12-19T08:00:0${reads}.000Z`;
  };
  try {
    const result = await ctx.registered.tool.execute(
      { title: 'A36 answered_at', persist: target, items: [{ id: 1, type: 'confirm' }] },
      exec,
    );
    assert.equal(result.pending, false);
    assert.equal(result.cancelled, false);
    assert.equal(result.answered_at, '2026-12-19T08:00:01.000Z');
    assert.equal(reads, 1, 'finish reads the host clock once for both copies');
    const saved = JSON.parse(await readFile(target, 'utf8'));
    assert.equal(saved.answered_at, result.answered_at, 'persisted and returned receipts share the same timestamp');
  } finally {
    Date.prototype.toISOString = original;
    await rm(dir, { recursive: true, force: true });
  }
});

test('A36 pending and cancelled results carry no answered_at; a settled resume does', async () => {
  const release = keepLoopAlive();
  try {
    const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
    panel.touch();
    const ctx = makeCtx(async () => { throw new Error('native card must not be used'); });
    const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
    const agent = { session: { id: 'sess-a36-field', cwd: '' }, cwd: '', status: 'idle' };
    const run = { agent, signal: new AbortController().signal };

    const first = await tool.execute(
      { title: 'A36 pending', items: [{ id: 1, type: 'confirm', op: 'A' }], wait_ms: 1000 },
      run,
    );
    assert.equal(first.pending, true);
    assert.equal('answered_at' in first, false, 'a pending receipt has no settlement time');
    panel.submit({ id: first.review_id, session: 'sess-a36-field', answers: [{ id: '1', selected: ['通过'] }] });
    const settled = await tool.execute({ review_id: first.review_id, wait_ms: 1000 }, run);
    assert.equal(settled.pending, false);
    assert.equal(typeof settled.answered_at, 'string', 'a settled receipt carries answered_at');
    assert.match(settled.answered_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

    const second = await tool.execute(
      { title: 'A36 cancelled', items: [{ id: 1, type: 'confirm', op: 'B' }], wait_ms: 1000 },
      run,
    );
    assert.equal(second.pending, true);
    assert.equal('answered_at' in second, false);
    const waiting = tool.execute({ review_id: second.review_id, wait_ms: 5000 }, run);
    await new Promise((resolve) => setTimeout(resolve, 20));
    panel.cancel({ id: second.review_id, session: 'sess-a36-field', reason: 'skipped' });
    const cancelled = await waiting;
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.cancel_reason, 'SKIPPED');
    assert.equal('answered_at' in cancelled, false, 'a cancelled receipt has no settlement time');
  } finally {
    release();
  }
});

test('persist outside the cwd subtree is refused by default', async () => {
  const target = path.join(tmpdir(), 'batch-review-outside-' + process.pid + '.json');
  const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
  apply(ctx);

  const result = await ctx.registered.tool.execute(
    { persist: target, items: [{ id: 1, type: 'confirm' }] },
    exec,
  );

  assert.equal(result.persisted, null);
  assert.match(result.persist_error, /越界/);
  assert.equal(result.summary.filled, 1, 'the verdict is still returned');
  await assert.rejects(() => readFile(target, 'utf8'), 'nothing may be written outside the cwd');
});

test('allowExternalPersist lifts the cwd-only rule', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'batch-review-ext-'));
  const target = path.join(dir, 'result.json');
  try {
    const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
    apply(ctx, { allowExternalPersist: true });

    const result = await ctx.registered.tool.execute(
      { persist: target, items: [{ id: 1, type: 'confirm' }] },
      exec,
    );

    assert.equal(result.persisted, target);
    assert.equal(JSON.parse(await readFile(target, 'utf8')).summary.total, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a failed persist never loses the review', async () => {
  const dir = await mkdtemp(path.join(process.cwd(), '.tmp-dirent-'));
  try {
    const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
    apply(ctx);

    // A directory is a write failure that is not a policy refusal.
    const result = await ctx.registered.tool.execute(
      { persist: dir, items: [{ id: 1, type: 'confirm' }] },
      exec,
    );

    assert.equal(result.persisted, null);
    assert.ok(result.persist_error, 'write failure is reported');
    assert.equal(result.summary.filled, 1, 'the verdict itself is still returned');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a large review uses the mounted panel instead of the native card', async () => {
  const panel = {
    available: () => true,
    begin: () => ({ id: 'r1', promise: Promise.resolve({ answers: [{ id: '1', selected: ['通过'] }] }) }),
  };
  const ctx = makeCtx(async () => {
    throw new Error('native card must not be used');
  });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 5 });
  const items = Array.from({ length: 5 }, (_, index) => ({ id: index + 1, type: 'confirm' }));

  const result = await tool.execute({ title: 'big', items }, exec);
  assert.equal(result.surface, 'panel');
  assert.equal(result.summary.total, 5);
  assert.equal(result.summary.filled, 1);
});

test('a small review still uses the native card even with a mounted panel', async () => {
  const panel = {
    available: () => true,
    begin: () => {
      throw new Error('panel must not be used');
    },
  };
  const ctx = makeCtx(async () => ({ answers: [] }));
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 5 });

  const result = await tool.execute({ items: [{ id: 1, type: 'confirm' }] }, exec);
  assert.equal(result.surface, 'cards');
  assert.equal(result.cancelled, false);
});

test('a single item uses the panel by default (threshold 1)', async () => {
  const panel = {
    available: () => true,
    begin: () => ({ id: 'r1', promise: Promise.resolve({ answers: [{ id: '1', selected: ['通过'] }] }) }),
  };
  const ctx = makeCtx(async () => {
    throw new Error('native card must not be used');
  });
  // No panelThreshold passed: the tool's own fallback must match DEFAULTS (1),
  // so an ordinary one-item review lands on the panel, not the card.
  const tool = makeBatchReviewTool(ctx, { panel });

  const result = await tool.execute({ items: [{ id: 1, type: 'confirm' }] }, exec);
  assert.equal(result.surface, 'panel');
  assert.equal(result.summary.total, 1);
  assert.equal(result.summary.filled, 1);
});

test('an unmounted panel falls back to the native card', async () => {
  const panel = {
    available: () => false,
    begin: () => {
      throw new Error('panel must not be used');
    },
  };
  const ctx = makeCtx(async () => ({ answers: [] }));
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 5 });
  const items = Array.from({ length: 6 }, (_, index) => ({ id: index + 1, type: 'confirm' }));

  const result = await tool.execute({ items }, exec);
  assert.equal(result.surface, 'cards');
});

test('a panel cancel becomes a cancelled result, not an exception', async () => {
  const panel = {
    available: () => true,
    begin: () => ({
      id: 'r1',
      promise: Promise.reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })),
    }),
  };
  const ctx = makeCtx(async () => {
    throw new Error('native card must not be used');
  });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 5 });
  const items = Array.from({ length: 5 }, (_, index) => ({ id: index + 1, type: 'confirm' }));

  const result = await tool.execute({ items }, exec);
  assert.equal(result.cancelled, true);
  assert.equal(result.surface, 'panel');
  assert.equal(result.cancel_reason, 'CANCELLED');
});

test('a panel skip becomes a SKIPPED result with its own wording', async () => {
  const panel = {
    available: () => true,
    begin: () => ({
      id: 'r2',
      promise: Promise.reject(Object.assign(new Error('skipped'), { code: 'SKIPPED' })),
    }),
  };
  const ctx = makeCtx(async () => {
    throw new Error('native card must not be used');
  });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 5 });
  const items = Array.from({ length: 5 }, (_, index) => ({ id: index + 1, type: 'confirm' }));

  const result = await tool.execute({ items }, exec);
  assert.equal(result.cancelled, true);
  assert.equal(result.cancel_reason, 'SKIPPED');
  assert.match(result.report_text, /跳过/);
  assert.doesNotMatch(result.report_text, /未获得答复（/, 'no nested parentheses in the report');
});

test('a warm but unreachable BUSY panel still falls back to the native card', async () => {
  const panel = {
    available: () => false,
    known: () => true,
    begin: () => {
      const error = new Error('busy');
      error.code = 'BUSY';
      throw error;
    },
  };
  let asked = 0;
  const ctx = makeCtx(async () => {
    asked += 1;
    return { answers: [{ id: '1', selected: ['通过'] }] };
  });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 2 });
  const items = [{ id: 1, type: 'confirm' }, { id: 2, type: 'confirm' }];

  const result = await tool.execute({ items }, exec);

  assert.equal(asked, 1, 'the native card took over');
  assert.equal(result.surface, 'cards');
  assert.equal(result.summary.filled, 1);
});

test('the panel receives the tool call abort signal', async () => {
  let received = 'unset';
  const panel = {
    available: () => true,
    begin: (request) => {
      received = request.signal;
      return { id: 'r1', promise: Promise.resolve({ answers: [] }) };
    },
  };
  const ctx = makeCtx(async () => {
    throw new Error('native card must not be used');
  });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 2 });
  const controller = new AbortController();

  const result = await tool.execute(
    { items: [{ id: 1 }, { id: 2 }] },
    { agent: {}, signal: controller.signal },
  );

  assert.equal(result.surface, 'panel');
  assert.equal(received, controller.signal);
});

test('the skill provider lists one candidate and returns Markdown without frontmatter', async () => {
  const provider = skillProvider();
  const candidates = await provider.list();
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].name, SKILL_NAME);
  assert.equal(candidates[0].provider, 'batch-review');
  assert.equal(typeof candidates[0].rank, 'number');
  assert.equal(candidates[0].resourceBase.kind, 'directory');

  const skill = await provider.get(candidates[0]);
  assert.equal(skill.name, SKILL_NAME);
  assert.ok(skill.content.includes('# 批阅表格'), 'body must be present');
  assert.equal(skill.content.startsWith('---'), false, 'frontmatter must be stripped');
});

test('a review above maxItems is rejected before anything renders', async () => {
  const ctx = makeCtx(async () => {
    throw new Error('must not ask the user');
  });
  const tool = makeBatchReviewTool(ctx, { maxItems: 3 });
  const items = Array.from({ length: 4 }, (_, index) => ({ id: index + 1, type: 'confirm' }));

  await assert.rejects(
    () => tool.execute({ items }, exec),
    (error) => error.code === 'TOO_MANY_ITEMS' && /条目过多/.test(error.message),
  );
});

test('the default item cap is 100 and the message tells the caller to split', async () => {
  const ctx = makeCtx(async () => {
    throw new Error('must not ask the user');
  });
  const tool = makeBatchReviewTool(ctx);
  const items = Array.from({ length: 101 }, (_, index) => ({ id: index + 1, type: 'confirm' }));

  await assert.rejects(
    () => tool.execute({ items }, exec),
    (error) => error.code === 'TOO_MANY_ITEMS' && /100/.test(error.message) && /分组和拆分/.test(error.message),
  );
});

test('exactly maxItems is still accepted', async () => {
  const ctx = makeCtx(async ({ questions }) => ({
    answers: questions.map((question) => ({ id: question.id, selected: ['通过'], custom: '' })),
  }));
  const tool = makeBatchReviewTool(ctx, { maxItems: 4, panelThreshold: 99 });
  const items = Array.from({ length: 4 }, (_, index) => ({ id: index + 1, type: 'confirm' }));

  const result = await tool.execute({ items }, exec);
  assert.equal(result.summary.total, 4);
  assert.equal(result.summary.filled, 4);
});

test('execute binds the panel review to the calling session', async () => {
  const seen = [];
  const fakePanel = {
    available: () => true,
    locale: 'zh',
    begin({ sessionId }) {
      seen.push(sessionId);
      return { id: 'fake-review', promise: Promise.resolve({ answers: [] }) };
    },
  };
  const tool = makeBatchReviewTool(
    { userQuestions: { ask: async () => ({ answers: [] }) } },
    { panel: fakePanel, config: { panelThreshold: 1 } },
  );
  const exec = { agent: { session: { id: 'sess-42' } }, signal: new AbortController().signal };
  await tool.execute({ items: [{ id: 1, type: 'confirm' }] }, exec);
  assert.deepEqual(seen, ['sess-42'], 'the asking session id reaches the panel');
});

test('the routing rule is injected by default and can be switched off', () => {
  const sections = [];
  const withPrompt = () => {
    const ctx = makeCtx(async () => ({ answers: [] }));
    ctx.inject = (deps, callback) => {
      if (!deps.includes('systemPrompt')) return () => {};
      callback({
        systemPrompt: {
          section(definition) {
            sections.push(definition);
            return () => {};
          },
        },
      });
      return () => {};
    };
    return ctx;
  };

  apply(withPrompt());
  assert.equal(sections.length, 1, 'the routing rule ships by default');
  assert.equal(sections[0].name, 'dsh-batch-review:routing');

  sections.length = 0;
  apply(withPrompt(), { injectRoutingRule: false });
  assert.equal(sections.length, 0, 'injectRoutingRule: false must not inject anything');
});

// --- 2026-11-14: 面板不可用时不再「静默降级」 ---

test('a warm but idle panel still gets the review, with a short pickup window', async () => {
  let seenTimeout = 'unset';
  const panel = {
    available: () => false,
    known: () => true,
    begin: (request) => {
      seenTimeout = request.timeoutMs;
      return { id: 'r1', promise: Promise.resolve({ answers: [{ id: '1', selected: ['通过'] }] }) };
    },
  };
  const ctx = makeCtx(async () => {
    throw new Error('native card must not be used');
  });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 2 });

  const result = await tool.execute({ items: [{ id: 1 }, { id: 2 }] }, exec);

  assert.equal(result.surface, 'panel');
  assert.equal(result.degraded, false);
  assert.equal(result.surface_reason, null);
  assert.equal(seenTimeout, 20000, 'a stale-but-known panel only gets the pickup probe');
});

test('an unreachable warm panel falls back to the card and marks the result degraded', async () => {
  const panel = {
    available: () => false,
    known: () => true,
    begin: () => ({
      id: 'r1',
      promise: Promise.reject(Object.assign(new Error('timeout'), { code: 'PANEL_TIMEOUT' })),
    }),
  };
  const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 5 });
  const items = Array.from({ length: 6 }, (_, index) => ({ id: index + 1, type: 'confirm' }));

  const result = await tool.execute({ items }, exec);

  assert.equal(result.surface, 'cards');
  assert.equal(result.degraded, true);
  assert.equal(result.surface_reason, 'panel-unreachable');
  assert.match(result.report_text, /⚠️/, 'the report says the panel did not take the review');
  assert.equal(result.cancelled, false, 'the card answer is still used');
});

test('a never-mounted panel marks the card fallback degraded instead of hiding it', async () => {
  const panel = {
    available: () => false,
    known: () => false,
    begin: () => {
      throw new Error('panel must not be used');
    },
  };
  const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 5 });
  const items = Array.from({ length: 6 }, (_, index) => ({ id: index + 1, type: 'confirm' }));

  const result = await tool.execute({ items }, exec);

  assert.equal(result.surface, 'cards');
  assert.equal(result.degraded, true);
  assert.equal(result.surface_reason, 'panel-unmounted');
  assert.match(result.report_text, /共 6 条/);
});

test('a BUSY panel fallback is reported as degraded', async () => {
  const panel = {
    available: () => false,
    known: () => true,
    begin: () => {
      throw Object.assign(new Error('busy'), { code: 'BUSY' });
    },
  };
  const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 2 });

  const result = await tool.execute({ items: [{ id: 1 }, { id: 2 }] }, exec);

  assert.equal(result.surface, 'cards');
  assert.equal(result.degraded, true);
  assert.equal(result.surface_reason, 'panel-busy');
});

test('a live review gets more total wait as the list grows', async () => {
  // The fake panel's promise never settles, so the only ref'd handle is this one.
  const release = keepLoopAlive();
  try {
    const seen = [];
    const panel = {
      available: () => true,
      timeoutMs: 900000,
      begin: (request) => {
        seen.push(request.timeoutMs);
        return {
          id: 'r' + seen.length,
          promise: new Promise(() => {}),
          review: { id: 'r' + seen.length, title: 'T', items: request.items },
        };
      },
    };
    const ctx = makeCtx(async () => ({ answers: [] }));
    const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });

    await tool.execute({ items: [{ id: 1 }, { id: 2 }], wait_ms: 100 }, exec);
    await tool.execute({
      items: Array.from({ length: 100 }, (_, i) => ({ id: i + 1 })),
      wait_ms: 100,
    }, exec);

    // The larger of the base (15 min) and 1 min/item: 2 items -> 15 min, 100 -> 100 min.
    assert.equal(seen[0], 900000);
    assert.equal(seen[1], 100 * 60000);
  } finally {
    release();
  }
});

test('the wait is the larger of the configured base and one minute per item, with no fixed cap', () => {
  // 1000 items ask for 1000 min, far past the old 45-minute cap.
  assert.equal(liveWaitMs({ timeoutMs: 900000 }, 1000), 1000 * 60 * 1000);
  // The per-item wait can also exceed a configured base: 100 items ask for 100
  // min even when the base is 60 min, because the larger of the two wins.
  assert.equal(liveWaitMs({ timeoutMs: 60 * 60 * 1000 }, 100), 100 * 60 * 1000);
  // A base larger than the per-item wait wins: 10 items ask for 10 min.
  assert.equal(liveWaitMs({ timeoutMs: 60 * 60 * 1000 }, 10), 60 * 60 * 1000);
  // The default base covers short lists.
  assert.equal(liveWaitMs({}, 10), 900000);
  assert.equal(liveWaitMs({ timeoutMs: 0 }, 1), Infinity, '0 = no total wait limit');
});

test('resending the same items while the panel waits reuses the review instead of degrading', async () => {
  const release = keepLoopAlive();
  try {
    const p = new BatchReviewPanel({ timeoutMs: 5000, unrefTimer: false });
    p.touch();
    const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
    const tool = makeBatchReviewTool(ctx, { panel: p, panelThreshold: 1 });
    const items = [{ id: 1, type: 'confirm' }];

    const first = await tool.execute({ items, wait_ms: 300 }, exec);
    assert.equal(first.pending, true);
    assert.equal(first.surface, 'panel');

    // The caller ignored pending and resent the same items: that must resume the
    // live review, not flip onto the native card.
    const second = await tool.execute({ items, wait_ms: 300 }, exec);

    assert.equal(second.surface, 'panel');
    assert.equal(second.surface_reason, null);
    assert.equal(second.pending, true);
    assert.equal(second.review_id, first.review_id);
    p.cancel({ id: first.review_id });
  } finally {
    release();
  }
});

test('a BUSY fallback says it on the first card question, not only in the report', async () => {
  const panel = {
    available: () => false,
    known: () => true,
    begin: () => {
      throw Object.assign(new Error('busy'), { code: 'BUSY' });
    },
  };
  let asked = null;
  const ctx = makeCtx(async (request) => {
    asked = request.questions;
    return { answers: [{ id: '1', selected: ['通过'] }] };
  });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 2 });

  const result = await tool.execute({ items: [{ id: 1 }, { id: 2 }] }, exec);

  assert.equal(result.surface, 'cards');
  assert.equal(result.surface_reason, 'panel-busy');
  assert.equal(asked.length, 2);
  // The person clicking saw the surface flip mid-fill: the first question has to
  // carry the explanation and the order of work, not just the agent's report.
  assert.match(asked[0].question, /面板正被另一个批阅占用/);
  assert.doesNotMatch(asked[1].question, /面板正被另一个批阅占用/);
});

test('a live panel BUSY without a full queue is refused directly instead of switching to the native card', async () => {
  const panel = {
    available: () => true,
    known: () => true,
    begin: () => { throw Object.assign(new Error('busy'), { code: 'BUSY' }); },
  };
  let cards = 0;
  const ctx = makeCtx(async () => { cards += 1; return { answers: [] }; });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  await assert.rejects(
    tool.execute({ title: 'T', items: [{ id: 1, type: 'confirm', label: 'Q' }] }, exec),
    (error) => error.code === 'PANEL_BUSY' && /另一次批阅正在进行/.test(error.message),
  );
  assert.equal(cards, 0, 'the live panel is not replaced by the native card');
});

test('a relative persist path resolves against the agent workspace', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'dsh-batch-review-persist-'));
  try {
    const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
    const tool = makeBatchReviewTool(ctx, { panelThreshold: 99 });

    const result = await tool.execute(
      { persist: 'out/review.json', items: [{ id: 1, type: 'confirm' }] },
      { agent: { cwd: dir }, signal: exec.signal },
    );

    assert.equal(result.persisted, path.join(dir, 'out', 'review.json'));
    const saved = JSON.parse(await readFile(result.persisted, 'utf8'));
    assert.equal(saved.summary.total, 1);
    assert.equal(saved.summary.filled, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});


test('a live panel returns pending with a review_id when the slice expires', async () => {
  const release = keepLoopAlive();
  try {
    const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
    panel.touch();
    const ctx = makeCtx(async () => {
      throw new Error('native card must not be used');
    });
    const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });

    const first = await tool.execute(
      { title: 'T', items: [{ id: 1, type: 'confirm', label: '保留标题' }], wait_ms: 1000 },
      exec,
    );
    assert.equal(first.pending, true);
    assert.equal(first.surface, 'panel');
    assert.ok(first.review_id, 'a pending call hands back the resumable id');
    assert.match(first.report_text, /review_id/);
    assert.match(first.report_text, /先记住这个 review_id/, 'the report tells the caller to keep the id');
    assert.match(first.report_text, /不要重新发这批条目/, 'and that resending is not a resume');
    assert.equal(first.summary.total, 1);

    // The review is still on the panel. Submit it, then resume: the verdicts
    // arrive on the resumed call, not lost with the expired slice.
    panel.submit({ id: first.review_id, answers: [{ id: '1', selected: ['通过'] }] });
    const resumed = await tool.execute({ review_id: first.review_id, wait_ms: 1000 }, exec);
    assert.equal(resumed.pending, false);
    assert.equal(resumed.review_id, first.review_id);
    assert.equal(resumed.items[0].verdict, '通过');
    assert.equal(resumed.items[0].title, '保留标题', 'a resumed review keeps the original title');
    assert.equal(resumed.summary.filled, 1);
  } finally {
    release();
  }
});

test('a panel timeout says the wait window expired instead of a generic abort', async () => {
  // A stub whose review is already rejected with PANEL_TIMEOUT: the real panel's
  // begin() deadline is the review's own wait (the base or 1 min per item), which
  // a short wait_ms slice cannot change.
  const panel = {
    available: () => true,
    known: () => true,
    begin: () => ({
      id: 'br-timeout',
      promise: Promise.reject(Object.assign(new Error('timeout'), { code: 'PANEL_TIMEOUT' })),
      review: { id: 'br-timeout', title: 'T', items: [{ id: '1', question: '标题' }] },
    }),
    peek: () => null,
    recent: () => null,
  };
  const tool = makeBatchReviewTool(makeCtx(async () => {
    throw new Error('native card must not be used');
  }), { panel, panelThreshold: 1 });

  const result = await tool.execute(
    { title: 'T', items: [{ id: 1, type: 'confirm', label: '标题' }], wait_ms: 1000 },
    exec,
  );
  assert.equal(result.cancelled, true);
  assert.equal(result.cancel_reason, 'PANEL_TIMEOUT');
  assert.match(result.report_text, /等待窗口耗尽/, 'the report names the real cause');
  assert.match(result.report_text, /续等/, 'and the usual cause: no resume');
});

test('resuming an unknown review id fails with a clear error', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  const tool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panel, panelThreshold: 1 });
  await assert.rejects(
    tool.execute({ review_id: 'br-missing' }, exec),
    (error) => /续等|resumable/.test(String(error.message)),
  );
});

test('wait_ms must be a positive number', async () => {
  const tool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panelThreshold: 99 });
  await assert.rejects(
    tool.execute({ wait_ms: -5, items: [{ id: 1 }] }, exec),
    (error) => /wait_ms/.test(String(error.message)),
  );
});

test('resuming a live review before submit waits another slice instead of failing', async () => {
  const release = keepLoopAlive();
  try {
    const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
    panel.touch();
    const ctx = makeCtx(async () => {
      throw new Error('native card must not be used');
    });
    const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });

    const first = await tool.execute(
      { title: 'T', items: [{ id: 1, type: 'confirm' }], wait_ms: 1000 },
      exec,
    );
    assert.equal(first.pending, true);

    // Resume while the review is still live (the user has not submitted yet): it
    // must wait another slice and return pending again, not throw.
    const second = await tool.execute({ review_id: first.review_id, wait_ms: 1000 }, exec);
    assert.equal(second.pending, true);
    assert.equal(second.review_id, first.review_id);

    // A submit completes the review; the next resume collects the verdicts.
    panel.submit({ id: first.review_id, answers: [{ id: '1', selected: ['通过'] }] });
    const third = await tool.execute({ review_id: first.review_id, wait_ms: 1000 }, exec);
    assert.equal(third.pending, false);
    assert.equal(third.items[0].verdict, '通过');
  } finally {
    release();
  }
});

test('apply wraps every panel route with the host admission fence', async () => {
  const registered = [];
  const ctx = makeCtx(async () => ({ answers: [] }));
  ctx.inject = (services, callback) => {
    assert.deepEqual(services, ['webServer']);
    callback({
      connection: {
        requestRejection(request) {
          return request?.headers?.origin === 'https://evil.example' ? 403 : undefined;
        },
      },
      webServer: {
        register(definition) {
          registered.push(definition);
          return () => {};
        },
      },
    });
    return () => {};
  };

  apply(ctx);

  assert.equal(registered.length, 5, 'every panel route is registered');
  for (const definition of registered) {
    assert.equal(typeof definition.handler, 'function');
    assert.equal(definition.kind, 'exact');
    assert.match(definition.path, /^\/api\/batch-review\//);
  }

  // The host fence answers first: a rejected request never reaches the panel's
  // own handler (a writeHead here would mean the route handler ran).
  for (const definition of registered) {
    const blocked = {
      statusCode: 0,
      ended: false,
      writeHead() {
        throw new Error('the route handler must not run for a rejected request on ' + definition.path);
      },
      end() {
        this.ended = true;
      },
    };
    await definition.handler({ headers: { origin: 'https://evil.example' } }, blocked);
    assert.equal(blocked.statusCode, 403, definition.path + ' is fenced');
    assert.equal(blocked.ended, true, definition.path + ' ends a rejected request');
  }

  // An admitted request falls through to the panel route: GET /state answers 200.
  let wrote = null;
  await registered[0].handler(
    { headers: {}, socket: { remoteAddress: '127.0.0.1', localAddress: '127.0.0.1' } },
    { statusCode: 0, writeHead(status) { wrote = status; }, end() {} },
  );
  assert.equal(wrote, 200);
});

test('a host abort ends the wait at once, returns the review_id and lets a later submit wake the agent (BUG-012)', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const woke = [];
  const agent = { session: { id: 'sess-a', cwd: '' }, cwd: '', followup: (message) => woke.push(message) };
  const ctx = makeCtx(async () => {
    throw new Error('native card must not be used');
  });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const controller = new AbortController();
  const startedAt = Date.now();
  const running = tool.execute(
    { title: 'T', items: [{ id: 1, type: 'confirm', op: 'A' }], wait_ms: 60000 },
    { agent, signal: controller.signal },
  );
  // Wait until the tool is genuinely parked on the review, then abort like the
  // host does when a permission preset switch invalidates the PTC environment.
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  const result = await running;
  assert.ok(Date.now() - startedAt < 5000, 'the aborted wait did not run to the 60 s slice');
  assert.equal(result.pending, true);
  assert.ok(result.review_id, 'the review_id is handed back even on the abort path');
  assert.equal(panel.peek(result.review_id).waiters, 0, 'the waiter count dropped immediately');
  panel.submit({ id: result.review_id, session: 'sess-a', answers: [{ id: '1', selected: ['通过'] }] });
  assert.equal(woke.length, 1, 'submit after the aborted wait wakes the asking agent');
});

test('A4 a second review from the same session queues behind the active one instead of degrading', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const live = panel.begin({
    title: 'T',
    items: [{ id: '1', question: 'Q' }],
    sessionId: 'sess-a',
    agent: { session: { id: 'sess-a' }, cwd: '' },
    timeoutMs: 30000,
  });
  live.promise.catch(() => {});
  const ctx = makeCtx(async () => {
    throw new Error('native card must not be used');
  });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const agent = { session: { id: 'sess-a', cwd: '' }, cwd: '' };
  const startedAt = Date.now();
  const result = await tool.execute(
    { title: '另一个批阅', items: [{ id: 1, type: 'confirm', op: 'B' }], wait_ms: 60000 },
    { agent, signal: new AbortController().signal },
  );
  assert.ok(Date.now() - startedAt < 1000, 'a queued review is reported at once instead of blocking a slice');
  assert.equal(result.pending, true);
  assert.equal(result.surface, 'panel');
  assert.equal(result.degraded, false);
  assert.equal(result.queued, true, 'the assistant is told this review is queued');
  assert.equal(result.queue_ahead, 1, 'how many reviews are ahead in its session');
  assert.match(result.report_text, /前面已有 1 个批阅/);
  assert.match(result.report_text, /重复或错误的批阅/);
  assert.notEqual(result.review_id, live.id, 'the queued review has its own resumable id');
  assert.equal(panel.state('sess-a').pending.id, live.id);
  assert.deepEqual(panel.state('sess-a').queued.map((entry) => entry.title), ['另一个批阅']);
  // Resuming while still queued waits its slice and reports the queue position again.
  const resumedWhileQueued = await tool.execute(
    { review_id: result.review_id, wait_ms: 1000 },
    { agent, signal: new AbortController().signal },
  );
  assert.equal(resumedWhileQueued.pending, true);
  assert.equal(resumedWhileQueued.queued, true);
  assert.equal(resumedWhileQueued.queue_ahead, 1);
  assert.match(resumedWhileQueued.report_text, /你的批阅正在排队/);
  assert.match(resumedWhileQueued.report_text, /前面已有 1 个批阅/);
  panel.submit({ id: live.id, session: 'sess-a', answers: [{ id: '1', selected: ['通过'] }] });
  await live.promise;
  assert.equal(panel.peek(result.review_id)?.id, result.review_id, 'the queued review is promoted after its own session settles');
  panel.cancel({ id: result.review_id, session: 'sess-a' });
});

test('A4 a different-session review is active in its own right beside another session\'s review', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const live = panel.begin({
    title: 'T',
    items: [{ id: '1', question: 'Q' }],
    sessionId: 'sess-a',
    agent: { session: { id: 'sess-a' }, cwd: '' },
    timeoutMs: 30000,
  });
  live.promise.catch(() => {});
  const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const agent = { session: { id: 'sess-b', cwd: '' }, cwd: '' };
  const result = await tool.execute(
    { title: '另一个批阅', items: [{ id: 1, type: 'confirm', op: 'B' }], wait_ms: 1000 },
    { agent, signal: new AbortController().signal },
  );
  assert.equal(result.surface, 'panel', 'A4: a live panel never degrades another session');
  assert.equal(result.pending, true);
  assert.equal(result.degraded, false);
  assert.ok(result.review_id, 'the caller gets its own review id');
  assert.notEqual(result.review_id, live.id, "another session's review id is not exposed");
  assert.equal(panel.state('sess-b').pending.id, result.review_id, 'the other session is active normally in its own right');
  assert.deepEqual(panel.state('sess-b').queued, [], 'different sessions do not queue behind each other');
  assert.equal(panel.state('sess-a').pending.id, live.id, 'the first session keeps its own active review');
  panel.cancel({ id: live.id, session: 'sess-a' });
  panel.cancel({ id: result.review_id, session: 'sess-b' });
});


test('a resumed review keeps the original item types in its rows', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const ctx = makeCtx(async () => { throw new Error('native card must not be used'); });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const agent = { session: { id: 'sess-types', cwd: '' }, cwd: '', status: 'idle' };
  const run = { agent, signal: new AbortController().signal };
  const first = await tool.execute({
    title: 'T',
    items: [
      { id: 1, type: 'text', label: '说明' },
      { id: 2, type: 'confirm', label: '确认' },
      { id: 3, type: 'scale', label: '评分', min: 1, max: 3 },
      { id: 4, type: 'bool', label: '开关' },
      { id: 5, type: 'choice', label: '选一个', options: [{ t: '甲' }, { t: '乙' }] },
    ],
    wait_ms: 1000,
  }, run);
  assert.equal(first.pending, true);
  panel.submit({
    id: first.review_id,
    session: 'sess-types',
    answers: [
      { id: '1', custom: '备注' },
      { id: '2', selected: ['通过'] },
      { id: '3', selected: ['2'] },
      { id: '4', selected: ['是'] },
      { id: '5', selected: ['甲'] },
    ],
  });
  const resumed = await tool.execute({ review_id: first.review_id }, run);
  assert.deepEqual(
    resumed.items.map((row) => [row.id, row.type, row.filled]),
    [['1', 'text', true], ['2', 'confirm', true], ['3', 'scale', true], ['4', 'bool', true], ['5', 'choice', true]],
  );
  assert.equal(resumed.items[0].note, '备注');
  assert.equal(resumed.items[1].verdict, '通过');
});

test('a live review that is skipped while being resumed returns a cancelled result', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const ctx = makeCtx(async () => { throw new Error('native card must not be used'); });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const agent = { session: { id: 'sess-resume-skip', cwd: '' }, cwd: '', status: 'idle' };
  const run = { agent, signal: new AbortController().signal };
  const first = await tool.execute(
    { title: 'T', items: [{ id: 1, type: 'confirm', op: 'A' }], wait_ms: 1000 },
    run,
  );
  assert.equal(first.pending, true);
  const resuming = tool.execute({ review_id: first.review_id, wait_ms: 5000 }, run);
  await new Promise((resolve) => setTimeout(resolve, 30));
  panel.cancel({ id: first.review_id, session: 'sess-resume-skip', reason: 'skipped' });
  const result = await resuming;
  assert.equal(result.cancelled, true, 'a skip during a resume is a structured result, not an exception');
  assert.equal(result.cancel_reason, 'SKIPPED');
  assert.equal(result.pending, false);
  assert.equal(result.review_id, first.review_id);
  assert.deepEqual(result.items, []);
  assert.match(result.report_text, /跳过/);
});

test('a warm panel awaiting the pickup window counts as a waiter and does not steer the agent', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  panel.lastPoll = Date.now() - 60000; // known, but its presence window has lapsed
  assert.equal(panel.available(), false);
  const steered = [];
  const agent = {
    session: { id: 'sess-warm', cwd: '' }, cwd: '', status: 'running',
    steer: (message) => steered.push(message),
    followup: (message) => steered.push(message),
  };
  const ctx = makeCtx(async () => { throw new Error('native card must not be used'); });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const running = tool.execute(
    { title: 'T', items: [{ id: 1, type: 'confirm', label: '确认' }] },
    { agent, signal: new AbortController().signal },
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  const live = panel.peek(panel.state('sess-warm').pending.id);
  assert.equal(live.waiters, 1, 'the pickup wait is a live waiter while it awaits the promise');
  panel.submit({ id: live.id, session: 'sess-warm', answers: [{ id: '1', selected: ['通过'] }] });
  const result = await running;
  assert.equal(result.surface, 'panel');
  assert.equal(result.summary.filled, 1);
  assert.equal(steered.length, 0, 'the caller received the verdicts directly, so no wake was sent');
  assert.equal(live.waiters, 0);
});

test('a warm panel that times out falls back to cards without a dead review_id', async () => {
  const panel = {
    available: () => false,
    known: () => true,
    begin: () => ({
      id: 'br-warm-timeout',
      promise: Promise.reject(Object.assign(new Error('timeout'), { code: 'PANEL_TIMEOUT' })),
      review: { id: 'br-warm-timeout', title: 'T', items: [{ id: '1', question: 'Q' }] },
    }),
  };
  const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const result = await tool.execute(
    { title: 'T', items: [{ id: 1, type: 'confirm', label: '标题' }] },
    { agent: { session: { id: 'sess-warm-timeout' }, cwd: '' }, signal: new AbortController().signal },
  );
  assert.equal(result.surface, 'cards');
  assert.equal(result.degraded, true);
  assert.equal(result.surface_reason, 'panel-unreachable');
  assert.equal(result.cancelled, false);
  assert.equal(result.review_id, undefined, 'the timed-out panel review must not be handed back as resumable');
  assert.equal(result.items[0].verdict, '通过');
});
test('a settled review cannot be resumed from another session either', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const ctx = makeCtx(async () => { throw new Error('native card must not be used'); });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const runA = {
    agent: { session: { id: 'sess-owner', cwd: '' }, cwd: '', status: 'idle' },
    signal: new AbortController().signal,
  };
  const first = await tool.execute(
    { title: 'T', items: [{ id: 1, type: 'confirm', op: 'A' }], wait_ms: 1000 },
    runA,
  );
  panel.submit({ id: first.review_id, session: 'sess-owner', answers: [{ id: '1', selected: ['通过'] }] });
  const runB = {
    agent: { session: { id: 'sess-intruder', cwd: '' }, cwd: '', status: 'idle' },
    signal: new AbortController().signal,
  };
  await assert.rejects(
    tool.execute({ review_id: first.review_id }, runB),
    (error) => /另一个会话|another session/.test(String(error.message)),
    'the session boundary applies to settled reviews as well as live ones',
  );
  // The owner still collects the verdicts with the same id.
  const owned = await tool.execute({ review_id: first.review_id }, runA);
  assert.equal(owned.items[0].verdict, '通过');
});
test('a caller without a session id cannot resume a pinned live or settled review (N7)', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  const live = panel.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], sessionId: 'sess-owner' });
  live.promise.catch(() => {});
  const tool = makeBatchReviewTool(makeCtx(async () => { throw new Error('native card must not be used'); }), { panel, panelThreshold: 1 });
  const runNoSession = { agent: { session: { cwd: '' }, cwd: '' }, signal: new AbortController().signal };
  await assert.rejects(
    tool.execute({ review_id: live.id, wait_ms: 1000 }, runNoSession),
    (error) => /另一个会话|another session/.test(String(error.message)),
    'a caller without a session id cannot resume a pinned live review',
  );
  panel.submit({ id: live.id, session: 'sess-owner', answers: [{ id: '1', selected: ['通过'] }] });
  await live.promise;
  await assert.rejects(
    tool.execute({ review_id: live.id }, runNoSession),
    (error) => /另一个会话|another session/.test(String(error.message)),
    'a caller without a session id cannot read a pinned settled review either',
  );
});
test('A4 a different-session review becomes active beside an existing panel instead of degrading to cards', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const ctx = makeCtx(async () => { throw new Error('native card must not be used'); });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const agentA = { session: { id: 'sess-queue-a', cwd: '' }, cwd: '', status: 'idle' };
  const liveA = panel.begin({
    title: 'A', items: [{ id: '1', question: 'QA' }], sessionId: 'sess-queue-a', agent: agentA, timeoutMs: 30000,
  });
  liveA.promise.catch(() => {});
  const runB = { agent: { session: { id: 'sess-queue-b', cwd: '' }, cwd: '', status: 'idle' }, signal: new AbortController().signal };
  const pendingB = await tool.execute(
    { title: 'B', items: [{ id: 1, type: 'confirm', label: 'QB' }], wait_ms: 1000 },
    runB,
  );
  assert.equal(pendingB.pending, true);
  assert.equal(pendingB.surface, 'panel');
  assert.equal(pendingB.degraded, false, 'a different session must pop up normally, not degrade');
  assert.notEqual(pendingB.review_id, liveA.id);
  const stateB = panel.state('sess-queue-b');
  assert.equal(stateB.pending.id, pendingB.review_id, 'B is already the active review of its own session');
  assert.deepEqual(stateB.queued, []);
  assert.deepEqual(stateB.waiting, [{ review_id: liveA.id, session_id: 'sess-queue-a', title: 'A', count: 1, queued: false, ahead: 0, created_at: new Date(liveA.review.createdAt).toISOString(), created_seq: liveA.review.createdSeq }]);
  assert.equal(panel.state('sess-queue-a').pending.id, liveA.id, 'A stays active in its session');
  panel.submit({ id: pendingB.review_id, session: 'sess-queue-b', answers: [{ id: '1', selected: ['通过'] }] });
  const result = await tool.execute({ review_id: pendingB.review_id }, runB);
  assert.equal(result.pending, false);
  assert.equal(result.items[0].verdict, '通过');
  assert.equal(result.items[0].type, 'confirm');
  panel.cancel({ id: liveA.id, session: 'sess-queue-a' });
});

test('A4 a warm-panel probe never queues behind another review', async () => {
  let seenQueue = 'unset';
  const panel = {
    available: () => false,
    known: () => true,
    begin: (request) => {
      seenQueue = request.queue;
      return { id: 'warm-1', promise: Promise.resolve({ answers: [{ id: '1', selected: ['通过'] }] }) };
    },
  };
  const tool = makeBatchReviewTool(makeCtx(async () => { throw new Error('native card must not be used'); }), { panel, panelThreshold: 1 });
  const result = await tool.execute(
    { title: 'T', items: [{ id: 1, type: 'confirm', label: 'Q' }] },
    { agent: { session: { id: 'sess-warm-queue', cwd: '' }, cwd: '' }, signal: new AbortController().signal },
  );
  assert.equal(seenQueue, false);
  assert.equal(result.surface, 'panel');
  assert.equal(result.items[0].verdict, '通过');
});

test('A4 a full same-session queue is rejected directly instead of falling back to the native card', async () => {
  const defaults = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  assert.equal(defaults.maxQueue, 10, 'the built-in same-session queue limit is 10');
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false, maxQueue: 0 });
  panel.touch();
  const agentA = { session: { id: 'sess-full-a', cwd: '' }, cwd: '', status: 'idle' };
  const liveA = panel.begin({ title: 'A', items: [{ id: '1', question: 'QA' }], sessionId: 'sess-full-a' });
  liveA.promise.catch(() => {});
  let cards = 0;
  const ctx = makeCtx(async () => { cards += 1; return { answers: [{ id: '1', selected: ['通过'] }] }; });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  try {
    await assert.rejects(
      tool.execute(
        { title: 'B', items: [{ id: 1, type: 'confirm', label: 'QB' }], wait_ms: 1000 },
        { agent: { session: { id: 'sess-full-a', cwd: '' } }, signal: new AbortController().signal },
      ),
      (error) => error.code === 'QUEUE_FULL' && error.queue_full === true && /排队已满/.test(error.message) && /0/.test(error.message),
    );
    assert.equal(cards, 0, 'a full queue on the live panel never creates a native-card review');
    assert.equal(panel.state('sess-full-a').queued.length, 0, 'the rejected review left no queue entry');
    assert.equal(panel.state('sess-full-a').pending.id, liveA.id, 'the active review is untouched');
  } finally {
    panel.cancel({ id: liveA.id, session: 'sess-full-a' });
  }
});
test('A28 a new review without visible assistant prose is refused before the panel or cards appear', async () => {
  const calls = [];
  const panel = {
    available() { calls.push('panel.available'); return true; },
    known() { return true; },
    begin() { calls.push('panel.begin'); throw new Error('must not begin'); },
  };
  const ctx = makeCtx(async () => { calls.push('cards.ask'); return { answers: [] }; });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const session = {
    id: 'sess-preamble',
    cwd: '',
    readEvents: async () => [{
      type: 'assistant/message',
      data: { message: { content: [{ type: 'reasoning', text: '需要用户确认' }, { type: 'tool-call' }] } },
    }],
  };
  await assert.rejects(
    tool.execute(
      { title: 'T', items: [{ id: 1, type: 'confirm' }], wait_ms: 1000 },
      { agent: { session, cwd: '', status: 'idle' }, signal: new AbortController().signal },
    ),
    (error) => error.code === 'PROSE_REQUIRED' && /没有先写正文/.test(error.message),
  );
  assert.deepEqual(calls, [], 'nothing was rendered and no review was created');
});

test('A28 visible prose before the tool call lets a new review start', async () => {
  const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
  const tool = makeBatchReviewTool(ctx, { panelThreshold: 1 });
  const events = [{
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '我想请你确认这一条。' }, { type: 'tool-call' }] } },
  }];
  const agent = { session: { id: 'sess-prose-ok', cwd: '', readEvents: async () => events }, cwd: '' };
  const result = await tool.execute(
    { title: 'T', items: [{ id: 1, type: 'confirm' }] },
    { agent, signal: new AbortController().signal },
  );
  assert.equal(result.cancelled, false);
  assert.equal(result.summary.filled, 1);
  assert.equal(result.items[0].verdict, '通过');
});

test('A28 the preamble gate also reads a synchronous snapshotEvents session', async () => {
  let snapshots = 0;
  const events = [{
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '请看这一条。' }, { type: 'tool-call' }] } },
  }];
  const session = {
    id: 'sess-snapshot', cwd: '', seq: events.length,
    snapshotEvents: (from, to) => { snapshots += 1; return events.slice(from, to); },
  };
  const ctx = makeCtx(async () => ({ answers: [{ id: '1', selected: ['通过'] }] }));
  const tool = makeBatchReviewTool(ctx, { panelThreshold: 1 });
  const result = await tool.execute(
    { title: 'T', items: [{ id: 1, type: 'confirm' }] },
    { agent: { session, cwd: '' }, signal: new AbortController().signal },
  );
  assert.ok(snapshots >= 1);
  assert.equal(result.items[0].filled, true);
});

test('A28 a resumed review is not gated on new prose', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const ctx = makeCtx(async () => { throw new Error('native card must not be used'); });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const prose = [{
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '请确认这一条。' }, { type: 'tool-call' }] } },
  }];
  const session = { id: 'sess-resume-prose', cwd: '', readEvents: async () => prose };
  const agent = { session, cwd: '', status: 'idle' };
  const run = { agent, signal: new AbortController().signal };
  const first = await tool.execute(
    { title: 'T', items: [{ id: 1, type: 'confirm', label: 'Q' }], wait_ms: 1000 },
    run,
  );
  assert.equal(first.pending, true);
  panel.submit({ id: first.review_id, session: 'sess-resume-prose', answers: [{ id: '1', selected: ['通过'] }] });
  session.readEvents = async () => [{
    type: 'assistant/message',
    data: { message: { content: [{ type: 'reasoning', text: 'no prose this step' }, { type: 'tool-call' }] } },
  }];
  const resumed = await tool.execute({ review_id: first.review_id }, run);
  assert.equal(resumed.items[0].verdict, '通过', 'resuming with review_id never needs a fresh preamble');
});
test('A4 reviews: one call submits several different reviews at once and returns their queue positions', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const ctx = makeCtx(async () => { throw new Error('native card must not be used'); });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const agent = { session: { id: 'sess-multi', cwd: '' }, cwd: '' };
  const run = { agent, signal: new AbortController().signal };
  const startedAt = Date.now();
  const batch = await tool.execute({
    title: '一次多组',
    reviews: [
      { title: '甲组', items: [{ id: 1, type: 'confirm', label: 'A1' }] },
      { title: '乙组', items: [{ id: 1, type: 'text', label: 'B1' }, { id: 2, type: 'confirm', label: 'B2' }] },
      { title: '丙组', items: [{ id: 1, type: 'scale', label: 'C1', min: 1, max: 3 }] },
    ],
  }, run);
  assert.ok(Date.now() - startedAt < 1000, 'the reviews entry returns immediately instead of waiting for answers');
  assert.equal(batch.pending, true);
  assert.equal(batch.batch, true);
  assert.equal(batch.review_ids.length, 3);
  assert.deepEqual(batch.reviews.map((entry) => [entry.title, entry.total, entry.queued, entry.queue_ahead]), [
    ['甲组', 1, false, 0],
    ['乙组', 2, true, 1],
    ['丙组', 1, true, 2],
  ]);
  assert.equal(panel.state('sess-multi').pending.id, batch.review_ids[0]);
  assert.deepEqual(panel.state('sess-multi').queued.map((entry) => entry.title), ['乙组', '丙组']);
  assert.match(batch.report_text, /共 3 份不同批阅/);
  assert.match(batch.report_text, /甲组/);
  assert.match(batch.report_text, /排队中，前面还有 1 个批阅/);
  for (const id of batch.review_ids) assert.match(batch.report_text, new RegExp(id));
  assert.match(batch.report_text, /请逐份续等/);
  // Each review has its own review_id and is resumed/answered independently, in FIFO order.
  panel.submit({ id: batch.review_ids[0], session: 'sess-multi', answers: [{ id: '1', selected: ['通过'] }] });
  const first = await tool.execute({ review_id: batch.review_ids[0] }, run);
  assert.equal(first.title, '甲组');
  assert.equal(first.items[0].verdict, '通过');
  assert.equal(panel.state('sess-multi').pending.id, batch.review_ids[1]);
  panel.submit({ id: batch.review_ids[1], session: 'sess-multi', answers: [{ id: '1', custom: '文本备注' }, { id: '2', selected: ['通过'] }] });
  const second = await tool.execute({ review_id: batch.review_ids[1] }, run);
  assert.equal(second.items.length, 2);
  assert.equal(second.items[0].type, 'text');
  assert.equal(second.items[0].note, '文本备注');
  assert.equal(second.items[1].verdict, '通过');
  panel.submit({ id: batch.review_ids[2], session: 'sess-multi', answers: [{ id: '1', selected: ['2'] }] });
  const third = await tool.execute({ review_id: batch.review_ids[2] }, run);
  assert.equal(third.items[0].type, 'scale');
  assert.equal(third.items[0].verdict, '2');
});

test('A4 reviews: invalid entries, mixed inputs and an offline panel are refused before creating anything', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const tool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panel, panelThreshold: 1 });
  const run = { agent: { session: { id: 'sess-multi-bad', cwd: '' }, cwd: '' }, signal: new AbortController().signal };
  await assert.rejects(
    tool.execute({ reviews: [{ title: 'ok', items: [{ id: 1, label: 'x' }] }, { title: 'bad', items: [] }] }, run),
    /items 不能为空/,
  );
  assert.equal(panel.state('sess-multi-bad').pending, null, 'an invalid later entry did not leave a partial batch');
  assert.deepEqual(panel.state('sess-multi-bad').queued, []);
  await assert.rejects(
    tool.execute({ reviews: [{ title: 'ok', items: [{ id: 1 }] }], items: [{ id: 1 }] }, run),
    /不能与 items 同时传/,
  );
  await assert.rejects(
    tool.execute({ review_id: 'br-unknown-or-live', reviews: [{ title: 'ok', items: [{ id: 1 }] }] }, run),
    /不能与 review_id 同时传/,
  );
  await assert.rejects(tool.execute({ reviews: [] }, run), /非空数组/);
  const offlinePanel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  const offlineTool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panel: offlinePanel, panelThreshold: 1 });
  await assert.rejects(
    offlineTool.execute({ reviews: [{ title: 'x', items: [{ id: 1 }] }] }, run),
    /需要面板在线/,
  );
});

test('A4 reviews: queue capacity is checked atomically before any review is created', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false, maxQueue: 1 });
  panel.touch();
  const tool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panel, panelThreshold: 1 });
  const run = { agent: { session: { id: 'sess-multi-cap', cwd: '' }, cwd: '' }, signal: new AbortController().signal };
  await assert.rejects(
    tool.execute({ reviews: [{ title: 'a', items: [{ id: 1 }] }, { title: 'b', items: [{ id: 1 }] }, { title: 'c', items: [{ id: 1 }] }] }, run),
    (error) => error.code === 'QUEUE_FULL' && error.queue_full === true && /最多还能接收 2 份新批阅/.test(error.message),
  );
  assert.equal(panel.state('sess-multi-cap').pending, null);
  assert.deepEqual(panel.state('sess-multi-cap').queued, []);
});

test('A4 reviews: duplicate entries in one batch are refused instead of collapsing to one review (N4)', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const tool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panel, panelThreshold: 1 });
  const run = { agent: { session: { id: 'sess-multi-duplicate', cwd: '' }, cwd: '' }, signal: new AbortController().signal };
  await assert.rejects(
    tool.execute({ reviews: [
      { title: '重复组', items: [{ id: 1, type: 'confirm', label: 1 }] },
      { title: '重复组', items: [{ id: 1, type: 'confirm', label: '1' }] },
    ] }, run),
    /重复/,
  );
  assert.equal(panel.state('sess-multi-duplicate').pending, null, 'the duplicate batch created no review');
  assert.deepEqual(panel.state('sess-multi-duplicate').queued, []);
});

test('A4 reviews: a non-null review_id is refused with reviews even when it was not a usable string (round13-4)', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const tool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panel, panelThreshold: 1 });
  const run = { agent: { session: { id: 'sess-rid-guard', cwd: '' }, cwd: '' }, signal: new AbortController().signal };
  for (const review_id of [123, '   ', '']) {
    await assert.rejects(
      tool.execute({ review_id, reviews: [{ title: 'x', items: [{ id: 1, label: 'x' }] }] }, run),
      /不能与 review_id 同时传/,
      `review_id ${JSON.stringify(review_id)} must not be silently ignored`,
    );
  }
  assert.equal(panel.state('sess-rid-guard').pending, null);
  assert.deepEqual(panel.state('sess-rid-guard').queued, []);
});

test('A4 reviews: a begin failure midway rolls back reviews already created in that batch (N13)', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const originalBegin = panel.begin.bind(panel);
  let calls = 0;
  panel.begin = (request) => {
    calls += 1;
    if (calls === 2) throw new Error('simulated begin failure');
    return originalBegin(request);
  };
  const tool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panel, panelThreshold: 1 });
  const run = { agent: { session: { id: 'sess-rollback', cwd: '' }, cwd: '' }, signal: new AbortController().signal };
  await assert.rejects(
    tool.execute({ reviews: [
      { title: 'a', items: [{ id: 1 }] },
      { title: 'b', items: [{ id: 1 }] },
      { title: 'c', items: [{ id: 1 }] },
    ] }, run),
    /simulated begin failure/,
  );
  assert.equal(calls, 2);
  assert.equal(panel.state('sess-rollback').pending, null, 'the first created review was rolled back');
  assert.deepEqual(panel.state('sess-rollback').queued, []);
  assert.equal(panel.recentReviews.length, 0, 'a rolled-back review is not kept in the settled cache');
});

test('A4 reviews: rolling back a failed batch never cancels a pre-existing review it reused (round13-1)', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const existing = panel.begin({
    title: '既有', items: [{ id: '1', question: 'Q1' }], sessionId: 'sess-reuse', timeoutMs: 30000, queue: true,
  });
  existing.promise.catch(() => {});
  const controller = new AbortController();
  const tool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panel, panelThreshold: 1 });
  const run = { agent: { session: { id: 'sess-reuse', cwd: '' }, cwd: '' }, signal: controller.signal };
  controller.abort();
  await assert.rejects(
    tool.execute({ reviews: [
      { title: '既有', items: [{ id: 1, type: 'confirm', label: 'Q1' }] },
      { title: '新组', items: [{ id: 1, type: 'confirm', label: 'Q2' }] },
    ] }, run),
    (error) => error.code === 'CANCELLED',
  );
  assert.equal(panel.peek(existing.id), existing.review, 'the reused review stays live after the failed batch');
  assert.equal(existing.review.settled, false);
  assert.equal(existing.review.error, null);
  panel.cancel({ id: existing.id, session: 'sess-reuse' });
});

test('A4 reviews: a mixed batch rolls back only a fresh review and keeps the reused one live (round13-1 self-review)', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const existing = panel.begin({ title: '既有', items: [{ id: '1', question: 'Q1' }], sessionId: 'sess-mixed-r13', timeoutMs: 30000, queue: true });
  existing.promise.catch(() => {});
  const originalBegin = panel.begin.bind(panel);
  let calls = 0;
  panel.begin = (request) => {
    calls += 1;
    if (calls === 3) throw new Error('boom after mixed batch');
    return originalBegin(request);
  };
  const tool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panel, panelThreshold: 1 });
  const run = { agent: { session: { id: 'sess-mixed-r13', cwd: '' }, cwd: '' }, signal: new AbortController().signal };
  await assert.rejects(tool.execute({ reviews: [
    { title: '新1', items: [{ id: 1, type: 'confirm', label: 'new' }] },
    { title: '既有', items: [{ id: 1, type: 'confirm', label: 'Q1' }] },
    { title: '新2', items: [{ id: 1, type: 'confirm', label: 'x' }] },
  ] }, run), /boom after mixed batch/);
  assert.equal(panel.peek(existing.id), existing.review, 'the reused review is still live');
  assert.equal(existing.review.settled, false);
  assert.equal(panel.state('sess-mixed-r13').pending.id, existing.id);
  assert.deepEqual(panel.state('sess-mixed-r13').queued, []);
  assert.equal(panel.recentReviews.length, 0, 'the rolled-back fresh review was not cached');
  panel.submit({ id: existing.id, session: 'sess-mixed-r13', answers: [{ id: '1', selected: ['ok'] }] });
  await existing.promise;
  assert.equal(existing.review.settled, true, 'the reused review still accepts the user answer');
  assert.equal(panel.recent(existing.id).settled, true);
});
test('A4 reviews: a clamped pending report names the real ceiling instead of NaN (round13-2)', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 120000, waitSliceMs: 900000, unrefTimer: false });
  panel.touch();
  const tool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panel, panelThreshold: 1 });
  const controller = new AbortController();
  const run = { agent: { session: { id: 'sess-clamp-report', cwd: '' }, cwd: '' }, signal: controller.signal };
  const timer = setTimeout(() => controller.abort(), 20);
  let result;
  try {
    result = await tool.execute({ title: '截断', items: [{ id: 1, type: 'confirm', label: 'Q' }] }, run);
  } finally {
    clearTimeout(timer);
  }
  assert.equal(result.pending, true, 'the host abort ended the wait without settling the review');
  assert.ok(result.review_id);
  assert.match(result.report_text, /本次请求等待 900 秒/, 'the configured default slice is named as requested');
  assert.match(result.report_text, /本次调用的等待上限 300 秒/);
  assert.doesNotMatch(result.report_text, /NaN/);
  const live = panel.peek(result.review_id);
  assert.ok(live, 'the review stays resumable after the truncated slice');
  live.promise.catch(() => {});
  panel.cancel({ id: result.review_id, session: 'sess-clamp-report' });
});

test('A4 reviews: every submitted review in a batch stays resumable in order (P0)', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const tool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panel, panelThreshold: 1 });
  const run = { agent: { session: { id: 'sess-multi-many', cwd: '' }, cwd: '' }, signal: new AbortController().signal };
  const batch = await tool.execute({
    reviews: Array.from({ length: 5 }, (_, index) => ({
      title: `组${index}`,
      items: [{ id: 1, type: 'confirm', label: `Q${index}` }],
    })),
  }, run);
  assert.equal(batch.review_ids.length, 5);
  for (const id of batch.review_ids) {
    panel.submit({ id, session: 'sess-multi-many', answers: [{ id: '1', selected: ['通过'] }] });
  }
  for (let index = 0; index < batch.review_ids.length; index += 1) {
    const result = await tool.execute({ review_id: batch.review_ids[index] }, run);
    assert.equal(result.title, `组${index}`);
    assert.equal(result.items[0].verdict, '通过');
  }
});

test('A28 the reviews entry is gated on visible assistant prose as well', async () => {
  const panel = new BatchReviewPanel({ timeoutMs: 30000, unrefTimer: false });
  panel.touch();
  const tool = makeBatchReviewTool(makeCtx(async () => ({ answers: [] })), { panel, panelThreshold: 1 });
  const session = {
    id: 'sess-multi-prose', cwd: '',
    readEvents: async () => [{
      type: 'assistant/message',
      data: { message: { content: [{ type: 'reasoning', text: 'no prose' }, { type: 'tool-call' }] } },
    }],
  };
  await assert.rejects(
    tool.execute({ reviews: [{ title: 'x', items: [{ id: 1 }] }] }, {
      agent: { session, cwd: '' }, signal: new AbortController().signal,
    }),
    (error) => error.code === 'PROSE_REQUIRED',
  );
  assert.equal(panel.state('sess-multi-prose').pending, null);
});

test('BUG-015 a subagent caller is refused before any panel or native card is created', async () => {
  const calls = [];
  const panel = {
    available() { calls.push('available'); return true; },
    known() { calls.push('known'); return true; },
    peek() { calls.push('peek'); return null; },
    begin() { calls.push('begin'); throw new Error('must not begin'); },
  };
  let asked = 0;
  const ctx = makeCtx(async () => { asked += 1; return { answers: [] }; });
  const tool = makeBatchReviewTool(ctx, { panel, panelThreshold: 1 });
  const agent = {
    session: { id: 'sess-child', cwd: '', header: { origin: 'subagent', parentSession: 'sess-parent' } },
    cwd: '',
  };
  const run = { agent, signal: new AbortController().signal };
  for (const args of [
    { title: 'T', items: [{ id: 1, type: 'confirm', label: 'Q' }] },
    { reviews: [{ title: 'T', items: [{ id: 1, type: 'confirm', label: 'Q' }] }] },
    { review_id: 'br-whatever' },
  ]) {
    await assert.rejects(tool.execute(args, run), (error) => {
      assert.equal(error.code, 'DELEGATED_CALLER');
      assert.match(error.message, /最终结果/);
      assert.match(error.message, /没有创建批阅/);
      return true;
    });
  }
  assert.deepEqual(calls, [], 'the panel is never consulted for a subagent');
  assert.equal(asked, 0, 'the native card is never used either');
  await assert.rejects(
    tool.execute({ title: 'T', items: [{ id: 1, type: 'confirm' }], lang: 'en' }, run),
    (error) => error.code === 'DELEGATED_CALLER' && /child agent's final result/.test(error.message) && /No review was created/.test(error.message),
  );
  assert.deepEqual(calls, []);
});

test('BUG-015 a caller without the subagent origin still uses the native card', async () => {
  for (const header of [undefined, { origin: 'user' }]) {
    let asked = 0;
    const ctx = makeCtx(async () => {
      asked += 1;
      return { answers: [{ id: '1', selected: ['通过'] }] };
    });
    const tool = makeBatchReviewTool(ctx);
    const session = header === undefined
      ? { id: 'sess-normal', cwd: '' }
      : { id: 'sess-normal', cwd: '', header };
    const result = await tool.execute(
      { title: 'T', items: [{ id: 1, type: 'confirm', label: 'Q' }] },
      { agent: { session, cwd: '' }, signal: new AbortController().signal },
    );
    assert.equal(asked, 1);
    assert.equal(result.items[0].verdict, '通过');
  }
});
