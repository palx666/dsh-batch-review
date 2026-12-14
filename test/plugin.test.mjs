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

test('a BUSY panel falls back to the native card instead of failing the call', async () => {
  const panel = {
    available: () => true,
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
    available: () => true,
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
    available: () => true,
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

test('a same-session BUSY returns the holder review_id instead of falling back to cards (BUG-011)', async () => {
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
  const result = await tool.execute(
    { title: '另一个批阅', items: [{ id: 1, type: 'confirm', op: 'B' }], wait_ms: 1000 },
    { agent, signal: new AbortController().signal },
  );
  assert.equal(result.pending, true);
  assert.equal(result.busy, true);
  assert.equal(result.surface, 'panel');
  assert.equal(result.degraded, false);
  assert.equal(result.review_id, live.id, 'the holder id comes back so the caller can resume');
  assert.match(result.report_text, new RegExp(live.id));
  panel.cancel({ id: live.id, session: 'sess-a' });
});

test('a BUSY holder from another session is not handed to the caller and still degrades to cards (BUG-011)', async () => {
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
  assert.equal(result.surface, 'cards');
  assert.equal(result.degraded, true);
  assert.equal(result.review_id, undefined, "another session's review id is not exposed");
  panel.cancel({ id: live.id, session: 'sess-a' });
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
  const live = panel.peek(panel.current.id);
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
