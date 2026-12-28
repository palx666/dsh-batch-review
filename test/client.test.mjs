import test from 'node:test';
import assert from 'node:assert/strict';

/**
 * The client bundle registers itself through `window.__ModuleLoader__.load`.
 * There is no DOM in node, so the test captures the definition, mocks the React
 * module table and the slot registry, and checks the contract the host relies on:
 * one factory, one dock registration, and no work at import time.
 */

let captured = null;
globalThis.window = {
  __ModuleLoader__: {
    load(definition) {
      captured = definition;
    },
  },
};

const appendedStyles = [];
const fakeDocument = {
  head: { appendChild(tag) { appendedStyles.push(tag); } },
  getElementById() { return null; },
  createElement() {
    return { id: '', dataset: {}, textContent: '', remove() {} };
  },
};
globalThis.document = fakeDocument;

await import('../lib/client.js?client-test=1');

const fakeReact = {
  // Components are not mounted in these tests; a marker lets a wrapper's
  // choice of component (or its explicit null) be asserted without a DOM.
  createElement(type, props, ...children) { return { type, props: { ...(props ?? {}), children } }; },
  useState(initial) { return [initial, () => {}]; },
  useEffect() {},
};

function loadModule() {
  assert.ok(captured !== null, 'the bundle must call window.__ModuleLoader__.load at import time');
  assert.equal(captured.id, 'dsh-batch-review');
  return captured.factory((name) => {
    if (name === 'react') return fakeReact;
    throw new Error('unexpected require(' + name + ')');
  });
}

test('the client bundle registers the dock panel, the settings section and the native plugin-page settings', () => {
  const registrations = [];
  const effects = [];
  const injected = [];
  const module = loadModule();
  assert.deepEqual(module.inject, ['slots']);

  module.apply({
    effect(fn) {
      effects.push(fn());
      return () => {};
    },
    slots: {
      inject(name, factory) {
        injected.push(name);
        if (name === 'conversation.input.dock' || name === 'settings.section' || name === 'plugins.bundle.settings') factory();
        return () => {};
      },
      register(definition, component) {
        registrations.push({ definition, component });
        return () => {};
      },
    },
  });

  // styles + the locale dictionary registration effect (the latter is a no-op
  // when the fake context has no locale service).
  assert.equal(effects.length, 2, 'styles and dictionaries are installed through ctx.effect');
  assert.deepEqual(injected, ['conversation.input.dock', 'settings.section', 'plugins.bundle.settings']);
  assert.equal(registrations.length, 3);
  const dock = registrations.find((entry) => entry.definition.name === 'conversation.input.dock');
  const section = registrations.find((entry) => entry.definition.name === 'settings.section');
  const bundle = registrations.find((entry) => entry.definition.name === 'plugins.bundle.settings');
  assert.equal(dock.definition.id, 'batch-review-panel');
  assert.equal(typeof dock.component, 'function');
  assert.equal(section.definition.id, 'batch-review');
  assert.equal(typeof section.component, 'function');

  // DSH 0.4.0-rc.1+ native Plugins page: a list entry on the bundle's Settings
  // tab, rendered only for our own bundle. Other bundles, rows and an absent
  // subject must get nothing from us.
  assert.equal(bundle.definition.id, 'batch-review-settings');
  assert.equal(typeof bundle.component, 'function');
  assert.equal(bundle.component({ subject: { kind: 'bundle', pkg: { name: 'someone-else' } } }), null);
  assert.equal(bundle.component({ subject: { kind: 'row', pkg: { name: 'dsh-batch-review' } } }), null);
  assert.equal(bundle.component({}), null);
  const rendered = bundle.component({ subject: { kind: 'bundle', pkg: { name: 'dsh-batch-review' } } });
  assert.equal(rendered.type, 'div');
  assert.equal(rendered.props.className, 'brx-plugin-settings');
  const [heading, form] = rendered.props.children;
  assert.deepEqual(heading.props.children, ['批阅面板'], 'the native plugin page needs its own visible section title');
  assert.equal(form.type, section.component, 'the plugin page must reuse the same settings form');
});

function cssRule(css, selector) {
  const marker = selector + '{';
  const start = css.indexOf(marker);
  assert.notEqual(start, -1, 'the client stylesheet must define ' + selector);
  const end = css.indexOf('}', start + marker.length);
  assert.notEqual(end, -1, selector + ' must close its declaration block');
  return css.slice(start + marker.length, end);
}

test('A38 long option text can wrap inside its own option at narrow widths', () => {
  appendedStyles.length = 0;
  const module = loadModule();
  module.apply(makeClientCtx(() => null).ctx);
  const style = appendedStyles.find((tag) => tag.id === 'dsh-batch-review-css');
  assert.ok(style, 'apply must install the client stylesheet');
  const css = style.textContent;

  // No-note options render as buttons inside the wrapping .brx-acts row. They
  // need their own class so the shared footer buttons keep their nowrap style;
  // this class lets a single long option shrink and wrap inside its own border.
  const optionButton = cssRule(css, '.brx-opt-btn');
  assert.match(optionButton, /(?:^|;)white-space:normal(?:;|$)/);
  assert.match(optionButton, /(?:^|;)overflow-wrap:anywhere(?:;|$)/);
  assert.match(optionButton, /(?:^|;)flex:0 1 auto(?:;|$)/);
  assert.match(optionButton, /(?:^|;)min-width:0(?:;|$)/);
  assert.match(optionButton, /(?:^|;)max-width:100%(?:;|$)/);

  // Stacked options (label + note) use spans inside .brx-opt; both spans must
  // be allowed to shrink and break so a long label or note cannot force the
  // button wider than the panel.
  const optionLabel = cssRule(css, '.brx-opt-t');
  assert.match(optionLabel, /(?:^|;)flex:0 1 auto(?:;|$)/);
  assert.match(optionLabel, /(?:^|;)min-width:0(?:;|$)/);
  assert.match(optionLabel, /(?:^|;)overflow-wrap:anywhere(?:;|$)/);
  const optionDescription = cssRule(css, '.brx-opt-d');
  assert.match(optionDescription, /(?:^|;)overflow-wrap:anywhere(?:;|$)/);

  // The no-note option branch must select that class; the shared .brx-btn
  // class alone keeps white-space:nowrap for footer and group buttons.
  assert.equal(typeof module.__test.optionButtonClass, 'function');
  assert.equal(module.__test.optionButtonClass('choice', false), 'brx-btn brx-opt-btn choice');
  assert.equal(module.__test.optionButtonClass('choice', true), 'brx-btn brx-opt-btn choice on');
});

test('a composition without the dock slot does not throw', () => {
  const module = loadModule();
  assert.doesNotThrow(() => {
    module.apply({
      effect(fn) { return fn(); },
      slots: {
        inject() { throw new Error('slot missing'); },
        register() { throw new Error('unreachable'); },
      },
    });
  });
});

/**
 * The settings page's patch builder is the one piece of client logic a wrong edit
 * silently breaks: posting the whole draft baked the resolved defaults + cordis
 * values into the settings file and froze the cordis layer for good (the P1 this
 * suite is meant to keep fixed). It is a pure function, so the three cases are
 * asserted directly instead of through a rendered component.
 */

function buildPatchOf() {
  const module = loadModule();
  assert.equal(typeof module.__test?.buildPatch, 'function',
    'the client module must expose buildPatch for the tests');
  return module.__test.buildPatch;
}

test('buildPatch sends only the keys the page changed', () => {
  const buildPatch = buildPatchOf();
  const baseline = { maxItems: 100, panelThreshold: 2, virtualThreshold: 500 };
  assert.deepEqual(buildPatch({ ...baseline, maxItems: 50 }, baseline), { maxItems: 50 });
  assert.deepEqual(buildPatch({ ...baseline, maxItems: 50, panelThreshold: 9 }, baseline),
    { maxItems: 50, panelThreshold: 9 });
});

test('buildPatch sends null for a cleared key so the override is dropped', () => {
  const buildPatch = buildPatchOf();
  const baseline = { maxItems: 100, panelThreshold: 2 };
  assert.deepEqual(buildPatch({ ...baseline, maxItems: null }, baseline), { maxItems: null });
  // A key that never had an override has nothing to drop: sending null would be
  // a write the server does not need.
  assert.deepEqual(buildPatch({ maxItems: null }, { panelThreshold: 2 }), {});
});

test('buildPatch sends nothing when the draft is untouched', () => {
  const buildPatch = buildPatchOf();
  const baseline = { maxItems: 100, panelThreshold: 2, allowExternalPersist: false };
  assert.deepEqual(buildPatch({ ...baseline }, baseline), {});
});

test('buildPatch never leaks untouched keys, which is the P1 regression', () => {
  const buildPatch = buildPatchOf();
  const baseline = { maxItems: 100, panelThreshold: 2, virtualThreshold: 500 };
  const fullDraft = { ...baseline, panelTimeoutMs: 900000 };
  // Only the requested key goes out; the resolved values of the other three stay
  // in memory and keep applying from the cordis layer.
  assert.deepEqual(buildPatch(fullDraft, baseline), { panelTimeoutMs: 900000 });
});

/**
 * The dictionary registration used to be the part of `apply` a fake context made
 * a no-op (no locale service), so `effects.length === 2` asserted the shell and
 * not the work. These two cases drive the real service through `ctx.get`, which
 * is the entry the host actually provides.
 */

function makeLocaleService() {
  const calls = [];
  return {
    calls,
    register(ns, locale, dict) {
      calls.push({ kind: 'register', ns, locale, dict });
      return () => { calls.push({ kind: 'unregister', locale }); };
    },
    getSnapshot() { return { active: 'en' }; },
  };
}

function makeClientCtx(get) {
  const effects = [];
  return {
    effects,
    ctx: {
      effect(fn) {
        const dispose = fn();
        effects.push(dispose);
        return () => {};
      },
      get,
      slots: {
        inject() { return () => {}; },
        register() { return () => {}; },
      },
    },
  };
}

const REGISTERED = [['dsh-batch-review', 'zh'], ['dsh-batch-review', 'en']];

test('apply registers both dictionaries with the per-locale signature and disposes them', () => {
  const module = loadModule();
  const service = makeLocaleService();
  const { effects, ctx } = makeClientCtx(() => service);
  module.apply(ctx);

  const registered = service.calls.filter((call) => call.kind === 'register');
  assert.deepEqual(registered.map((call) => [call.ns, call.locale]), REGISTERED);
  for (const call of registered) {
    assert.equal(typeof call.dict, 'object', 'each locale ships a dictionary object');
    assert.ok(Object.keys(call.dict).length > 0, 'the dictionary is not empty');
  }

  // The disposers the effect collected must reach both registered locales.
  effects[1]();
  assert.deepEqual(
    service.calls.filter((call) => call.kind === 'unregister').map((call) => call.locale),
    ['zh', 'en'],
  );
});

test('dictionaries are registered when the locale service appears after apply', () => {
  const module = loadModule();
  const service = makeLocaleService();
  const ref = { current: null };
  const { ctx } = makeClientCtx(() => ref.current);
  module.apply(ctx);

  assert.equal(service.calls.length, 0, 'a missing service must not register anything');

  // The service appears late; the next resolve (a render calls `activeLang`) registers.
  ref.current = service;
  assert.equal(module.__test.activeLang(), 'en');
  assert.deepEqual(
    service.calls.filter((call) => call.kind === 'register').map((call) => [call.ns, call.locale]),
    REGISTERED,
  );

  // A later resolve reuses the cached service and must not register a second time.
  module.__test.activeLang();
  assert.equal(service.calls.filter((call) => call.kind === 'register').length, 2);
});

test('activeLang prefers <html lang> so a panel mounted before the locale service follows the UI language', () => {
  const module = loadModule();
  const service = makeLocaleService();
  const { ctx } = makeClientCtx(() => service);
  module.apply(ctx);

  // The document is the host's own signal; it wins over the snapshot so a panel
  // that mounted before the locale service still shows the active language.
  // `activeLang` returns the raw tag; callers map it through `pickLang`.
  globalThis.document.documentElement = { lang: 'zh-CN' };
  try {
    assert.equal(module.__test.activeLang(), 'zh-CN');
    globalThis.document.documentElement = { lang: 'en-US' };
    assert.equal(module.__test.activeLang(), 'en-US');
  } finally {
    delete globalThis.document.documentElement;
  }

  // Without the attribute the snapshot still decides (the fake service says en).
  assert.equal(module.__test.activeLang(), 'en');
});

test('fixed verdict tones render in the active UI language regardless of the labels the review shipped with', () => {
  const module = loadModule();

  globalThis.document.documentElement = { lang: 'en-US' };
  try {
    // The tool ships the labels in the language the review started with, so a
    // review started before the panel reported a language keeps Chinese ones.
    assert.equal(module.__test.verdictText('pass', '通过'), 'Pass');
    assert.equal(module.__test.verdictText('fail', '不通过'), 'Fail');
    assert.equal(module.__test.verdictText('pending', '待定'), 'Pending');
    assert.equal(module.__test.verdictText('yes', '是'), 'Yes');
    assert.equal(module.__test.verdictText('no', '否'), 'No');
    // Caller-supplied choices keep their own text.
    assert.equal(module.__test.verdictText('choice', '方案 A'), '方案 A');

    globalThis.document.documentElement = { lang: 'zh-CN' };
    assert.equal(module.__test.verdictText('pass', '通过'), '通过');
  } finally {
    delete globalThis.document.documentElement;
  }
});
test('collapseUi flips the card class, label and aria state', () => {
  const module = loadModule();
  globalThis.document.documentElement = { lang: 'zh-CN' };
  try {
    assert.deepEqual(module.__test.collapseUi(false), {
      collapsed: false,
      cardClass: 'brx-card',
      icon: '▾',
      label: '收起',
      expanded: true,
    });
    // The collapsed card keeps the header (title, progress, filled count) and
    // hides the list and footer through the class; the button turns into 展开.
    assert.deepEqual(module.__test.collapseUi(true), {
      collapsed: true,
      cardClass: 'brx-card collapsed',
      icon: '▴',
      label: '展开',
      expanded: false,
    });
  } finally {
    delete globalThis.document.documentElement;
  }
  globalThis.document.documentElement = { lang: 'en-US' };
  try {
    assert.equal(module.__test.collapseUi(false).label, 'Collapse');
    assert.equal(module.__test.collapseUi(true).label, 'Expand');
  } finally {
    delete globalThis.document.documentElement;
  }
});

test('the zh and en client dictionaries carry the same keys, including the collapse copy', () => {
  const module = loadModule();
  const service = makeLocaleService();
  const { ctx } = makeClientCtx(() => service);
  module.apply(ctx);
  const registered = service.calls.filter((call) => call.kind === 'register');
  const zh = registered.find((call) => call.locale === 'zh').dict;
  const en = registered.find((call) => call.locale === 'en').dict;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  assert.equal(zh['panel.collapse'], '收起');
  assert.equal(zh['panel.expand'], '展开');
  assert.equal(en['panel.collapse'], 'Collapse');
  assert.equal(en['panel.expand'], 'Expand');
  assert.equal(zh['panel.resize'], '拖动调整高度');
  assert.equal(en['panel.resize'], 'Drag to resize');
});

test('progressUi reports the filled and unfilled parts the progress row renders', () => {
  const progressUi = loadModule().__test.progressUi;
  assert.deepEqual(progressUi(2, 5), { filled: 2, total: 5, unfilled: 3, percent: 40 });
  assert.deepEqual(progressUi(0, 4), { filled: 0, total: 4, unfilled: 4, percent: 0 });
  assert.deepEqual(progressUi(4, 4), { filled: 4, total: 4, unfilled: 0, percent: 100 });
  assert.deepEqual(progressUi(9, 4), { filled: 4, total: 4, unfilled: 0, percent: 100 }, 'clamped');
  assert.deepEqual(progressUi(Number.NaN, 0), { filled: 0, total: 0, unfilled: 0, percent: 0 });
});

test('A4 jump uses uiWorkspace.openSession and names come from the session list', () => {
  const module = loadModule();
  const opened = [];
  const { ctx } = makeClientCtx((name) => {
    if (name === 'uiWorkspace') return { openSession(id) { opened.push(id); } };
    if (name === 'sessions') return { list: { getSnapshot: () => ({ byId: { 'sess-9': { displayTitle: '皮肤优化' } } }) } };
    return null;
  });
  module.apply(ctx);
  assert.equal(module.__test.openSessionById('sess-9'), true);
  assert.deepEqual(opened, ['sess-9']);
  assert.equal(module.__test.sessionDisplayName('sess-9'), '皮肤优化');
  assert.equal(module.__test.sessionDisplayName('missing'), '');
  assert.equal(module.__test.openSessionById(''), false);
});

test('A4 a missing uiWorkspace never throws from the notice jump', () => {
  const module = loadModule();
  const { ctx } = makeClientCtx(() => null);
  module.apply(ctx);
  assert.equal(module.__test.openSessionById('sess-1'), false);
  assert.equal(module.__test.sessionDisplayName('sess-1'), '');
});

test('clampPanelHeight keeps a dragged panel between the floor and most of the viewport', () => {
  const clamp = loadModule().__test.clampPanelHeight;
  assert.equal(clamp(320, 800), 320);
  assert.equal(clamp(10, 800), 220);
  assert.equal(clamp(5000, 800), 720);
  assert.equal(clamp('400', 800), 400);
  assert.equal(clamp(Number.NaN, 800), 220);
  // No usable viewport: the 720px fallback bounds it at 90%.
  assert.equal(clamp(9999), 648);
});
function withSessionStorage(run) {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'sessionStorage');
  const previous = globalThis.sessionStorage;
  const store = new Map();
  globalThis.sessionStorage = {
    getItem(key) { return store.has(key) ? store.get(key) : null; },
    setItem(key, value) { store.set(key, String(value)); },
  };
  try {
    return run(store);
  } finally {
    if (had) globalThis.sessionStorage = previous;
    else delete globalThis.sessionStorage;
  }
}

test('A4 drafts survive switching between reviews/sessions and are restored after a reload', () => {
  withSessionStorage(() => {
    const module = loadModule();
    module.__test.saveDraftFor('br-a', { 1: { selected: ['通过'], note: 'A 的备注' } });
    module.__test.saveDraftFor('br-b', { 1: { selected: [], note: 'B 的备注' } });
    assert.deepEqual(module.__test.draftFor('br-a'), { 1: { selected: ['通过'], note: 'A 的备注' } });
    assert.deepEqual(module.__test.draftFor('br-b'), { 1: { selected: [], note: 'B 的备注' } });
    // A reload in the same tab re-runs the client module reading the same store.
    const reloaded = loadModule();
    assert.deepEqual(reloaded.__test.draftFor('br-a'), { 1: { selected: ['通过'], note: 'A 的备注' } });
    assert.deepEqual(reloaded.__test.draftFor('br-b'), { 1: { selected: [], note: 'B 的备注' } });
    reloaded.__test.dropDraftFor('br-a');
    assert.deepEqual(reloaded.__test.draftFor('br-a'), {}, 'submitted review draft is dropped');
    assert.deepEqual(reloaded.__test.draftFor('br-b'), { 1: { selected: [], note: 'B 的备注' } }, 'other draft kept');
  });
});

test('draft retention scales with a raised same-session queue limit and keeps at least 20', () => {
  const module = loadModule();
  assert.equal(module.__test.draftLimitForQueue(undefined), 20);
  assert.equal(module.__test.draftLimitForQueue(3), 20);
  assert.equal(module.__test.draftLimitForQueue(10), 20);
  assert.equal(module.__test.draftLimitForQueue(100), 101);
  withSessionStorage(() => {
    const fresh = loadModule();
    assert.equal(fresh.__test.noteQueueLimit(100), 101);
    for (let index = 0; index < 101; index += 1) {
      fresh.__test.saveDraftFor(`br-${index}`, { 1: { selected: ['通过'] } });
    }
    assert.deepEqual(fresh.__test.draftFor('br-0'), { 1: { selected: ['通过'] } }, 'the whole queue-derived budget is kept');
    fresh.__test.saveDraftFor('br-101', { 1: { selected: ['通过'] } });
    assert.deepEqual(fresh.__test.draftFor('br-0'), {}, 'the oldest draft is evicted only past the raised limit');
  });
});

test('A4 the old single-record draft shape is migrated, not discarded', () => {
  withSessionStorage((store) => {
    store.set('dsh-batch-review:draft', JSON.stringify({ id: 'legacy-review', draft: { 7: { selected: ['通过'] } } }));
    const module = loadModule();
    assert.deepEqual(module.__test.draftFor('legacy-review'), { 7: { selected: ['通过'] } });
  });
});

test('A4 polish: queued and cross-session notices merge newest-on-top by created_at', () => {
  const module = loadModule();
  const ownQueued = [
    { title: 'own-old', ahead: 1, created_at: '2026-12-15T10:00:00.000Z' },
    { title: 'own-new', ahead: 2, created_at: '2026-12-15T10:02:00.000Z' },
  ];
  const waitingOthers = [
    { session_id: 'sess-b', title: 'other-mid', count: 1, queued: false, ahead: 0, created_at: '2026-12-15T10:01:00.000Z' },
    { session_id: 'sess-c', title: 'other-newest', count: 1, queued: true, ahead: 1, created_at: '2026-12-15T10:03:00.000Z' },
  ];
  const ordered = module.__test.orderedNoticeEntries(ownQueued, waitingOthers);
  assert.deepEqual(ordered.map(({ kind, entry }) => kind + ':' + entry.title), [
    'other:other-newest', 'own:own-new', 'other:other-mid', 'own:own-old',
  ]);
  assert.deepEqual(ordered.slice().reverse().map((row) => row.at), [
    Date.parse('2026-12-15T10:00:00.000Z'),
    Date.parse('2026-12-15T10:01:00.000Z'),
    Date.parse('2026-12-15T10:02:00.000Z'),
    Date.parse('2026-12-15T10:03:00.000Z'),
  ], 'reading the rendered list from bottom to top is chronological');
});

test('A4 polish: notice keys separate two reviews in the same session so one dismissal never hides the next', () => {
  const noticeKey = loadModule().__test.noticeKey;
  const first = { session_id: 'sess-a', title: 'T', created_at: '2026-12-15T10:00:00.000Z' };
  const second = { session_id: 'sess-a', title: 'T', created_at: '2026-12-15T10:01:00.000Z' };
  assert.notEqual(noticeKey(first), noticeKey(second));
  assert.equal(noticeKey({ ...first }), noticeKey(first));
  assert.equal(noticeKey(null), '');
});

test('A4 polish: ignoring a cross-session notice hides only that review, not the next one', () => {
  const module = loadModule();
  const waiting = [
    { session_id: 'sess-b', title: 'old', count: 1, queued: false, ahead: 0, created_at: '2026-12-15T10:00:00.000Z' },
    { session_id: 'sess-c', title: 'new', count: 1, queued: true, ahead: 1, created_at: '2026-12-15T10:02:00.000Z' },
  ];
  const own = [{ title: 'own', ahead: 1, created_at: '2026-12-15T10:01:00.000Z' }];
  const dismissed = new Set([module.__test.noticeKey(waiting[1])]);
  assert.deepEqual(
    module.__test.visibleNoticeEntries(own, waiting, dismissed).map(({ entry }) => entry.title),
    ['own', 'old'],
    'newest first with the ignored review removed; the own queue note is never hidden',
  );
  const newer = [{ ...waiting[1], created_at: '2026-12-15T10:03:00.000Z' }];
  assert.ok(
    module.__test.visibleNoticeEntries(own, newer, dismissed).some(({ entry }) => entry.title === 'new'),
    'a newer review from the same session starts visible again',
  );
});

test('A4 polish: dismissed notice keys survive a tab reload via sessionStorage', () => {
  withSessionStorage(() => {
    const module = loadModule();
    module.__test.saveDismissedKeys(['a', 'b']);
    assert.deepEqual(module.__test.loadDismissedKeys(), ['a', 'b']);
    assert.deepEqual(loadModule().__test.loadDismissedKeys(), ['a', 'b']);
  });
});

test('A4 polish: same-millisecond notices sort by created_seq (newest last-created on top)', () => {
  const module = loadModule();
  const at = '2026-12-15T10:00:00.000Z';
  const own = [
    { title: 'second', ahead: 2, created_at: at, created_seq: 11 },
    { title: 'third', ahead: 3, created_at: at, created_seq: 12 },
  ];
  assert.deepEqual(
    module.__test.orderedNoticeEntries(own, []).map(({ entry }) => entry.title),
    ['third', 'second'],
    'identical Date.now() timestamps fall back to the monotonic sequence',
  );
});

test('BUG-016: noticeKey is the review id, stable across display fields and queue changes', () => {
  const module = loadModule();
  const noticeKey = module.__test.noticeKey;
  const base = { review_id: 'br-abc-1', session_id: 'sess-a', title: 'T', count: 1, queued: false, ahead: 0, created_at: '2026-12-15T10:00:00.000Z', created_seq: 12 };
  assert.equal(noticeKey(base), 'review:br-abc-1');
  assert.equal(noticeKey({ ...base, created_at: '2026-12-15T10:03:00.000Z', created_seq: 99, title: 'renamed', queued: true, ahead: 2 }), 'review:br-abc-1');
  assert.notEqual(noticeKey({ ...base, review_id: 'br-abc-2' }), noticeKey(base));
  assert.equal(noticeKey(null), '');
});

test('BUG-016: dismissals saved with old composite keys still hide the same notice', () => {
  const module = loadModule();
  const entry = { review_id: 'br-old-1', session_id: 'sess-b', title: 'T', count: 1, queued: false, ahead: 0, created_at: '2026-12-15T10:00:00.000Z', created_seq: 7 };
  const [withSeq, withoutSeq] = module.__test.legacyNoticeKeys(entry);
  assert.equal(withSeq, 'sess-b|2026-12-15T10:00:00.000Z|7|T');
  assert.equal(withoutSeq, 'sess-b|2026-12-15T10:00:00.000Z|T');
  for (const oldKey of [withSeq, withoutSeq]) {
    assert.deepEqual(module.__test.visibleNoticeEntries([], [entry], new Set([oldKey])), [], 'old dismissal honoured');
  }
  const renamed = { ...entry, review_id: 'br-old-2', title: 'another review' };
  assert.equal(module.__test.visibleNoticeEntries([], [renamed], new Set([withSeq, withoutSeq])).length, 1);
});

test('BUG-016: ignoring a notice survives a queue change and a fresh module load (tab reload)', () => {
  withSessionStorage(() => {
    const first = loadModule();
    const entry = { review_id: 'br-reload-1', session_id: 'sess-b', title: 'T', count: 1, queued: false, ahead: 0, created_at: '2026-12-15T10:00:00.000Z', created_seq: 7 };
    assert.equal(first.__test.rememberDismissedNotice(entry), true);
    assert.deepEqual([...first.__test.dismissedSnapshot()], ['review:br-reload-1']);
    const moved = { ...entry, queued: true, ahead: 2, created_seq: 44 };
    assert.deepEqual(first.__test.visibleNoticeEntries([], [moved], first.__test.dismissedSnapshot()), []);
    const reloaded = loadModule();
    assert.deepEqual(reloaded.__test.visibleNoticeEntries([], [moved], reloaded.__test.dismissedSnapshot()), []);
    assert.deepEqual(reloaded.__test.loadDismissedKeys(), ['review:br-reload-1']);
    const other = { ...entry, review_id: 'br-reload-2', created_at: '2026-12-15T10:01:00.000Z' };
    assert.equal(reloaded.__test.visibleNoticeEntries([], [other], reloaded.__test.dismissedSnapshot()).length, 1);
  });
});

test('BUG-016: a dismissal survives a dock remount even when sessionStorage cannot be written', () => {
  const had = Object.prototype.hasOwnProperty.call(globalThis, 'sessionStorage');
  const previous = globalThis.sessionStorage;
  globalThis.sessionStorage = {
    getItem() { throw new Error('storage blocked'); },
    setItem() { throw new Error('storage blocked'); },
  };
  try {
    const module = loadModule();
    const entry = { review_id: 'br-remount-1', session_id: 'sess-b', title: 'T', count: 1, queued: false, ahead: 0, created_at: '2026-12-15T10:00:00.000Z', created_seq: 7 };
    assert.equal(module.__test.rememberDismissedNotice(entry), true);
    assert.equal(module.__test.rememberDismissedNotice(entry), false, 'dismissal is idempotent');
    const snapshot = module.__test.dismissedSnapshot();
    assert.equal(snapshot.has('review:br-remount-1'), true);
    assert.deepEqual(module.__test.visibleNoticeEntries([], [entry], snapshot), []);
  } finally {
    if (had) globalThis.sessionStorage = previous;
    else delete globalThis.sessionStorage;
  }
});

test('BUG-016: dismissing by review id clears the matching legacy alias keys', () => {
  withSessionStorage((store) => {
    const module = loadModule();
    const entry = { review_id: 'br-clean-1', session_id: 'sess-b', title: 'T', count: 1, queued: false, ahead: 0, created_at: '2026-12-15T10:00:00.000Z', created_seq: 7 };
    const [withSeq, withoutSeq] = module.__test.legacyNoticeKeys(entry);
    module.__test.saveDismissedKeys([withSeq, withoutSeq]);
    const fresh = loadModule();
    assert.equal(fresh.__test.rememberDismissedNotice(entry), true);
    assert.deepEqual([...fresh.__test.dismissedSnapshot()], ['review:br-clean-1']);
    assert.deepEqual(JSON.parse(store.get('dsh-batch-review:notices-dismissed')), ['review:br-clean-1']);
  });
});
