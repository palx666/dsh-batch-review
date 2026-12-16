import test from 'node:test';
import assert from 'node:assert/strict';

import {
  idOf,
  titleOf,
  detailOf,
  toQuestion,
  normalizeItems,
  buildRows,
  buildReport,
  cancelledReport,
  pendingReport,
  sliceOf,
  clampSlice,
  waitSlice,
  waitHeld,
  preambleVisibleFromEvents,
  batchPendingReport,
} from '../lib/tool.js';
import { liveWaitMs } from '../lib/tool.js';
import { BatchReviewPanel } from '../lib/panel.js';

test('idOf keeps explicit ids and falls back to the 1-based position', () => {
  assert.equal(idOf({ id: 7 }, 0), '7');
  assert.equal(idOf({ id: 'abc' }, 1), 'abc');
  assert.equal(idOf({}, 2), '3');
  assert.equal(idOf({ id: 0 }, 0), '0');
});

test('titleOf prefers label, then op, then a numbered fallback', () => {
  assert.equal(titleOf({ label: 'L', op: 'O' }, '1'), 'L');
  assert.equal(titleOf({ op: 'O' }, '1'), 'O');
  assert.equal(titleOf({}, '1'), '第 1 条');
});

// A resumed review carries the panel's own schema (question), not the caller's
// label/op fields: without this fallback the report degraded to "第 N 条".
test('titleOf keeps the panel question when resuming a live review', () => {
  assert.equal(titleOf({ question: '恢复的标题' }, '1'), '恢复的标题');
  assert.equal(titleOf({ question: 'Q', label: 'L' }, '1'), 'L');
});

test('toQuestion maps confirm items onto the host schema', () => {
  const question = toQuestion({ id: 1, type: 'confirm', op: '重启', expect: '不白屏' }, 0);
  assert.deepEqual(question, {
    id: '1',
    // The explanation is folded into the title: the host card's own detail row is
    // mis-indented (2px against the header's 24px) and keeps the primary colour.
    question: '重启 — 不白屏',
    header: '#1',
    multiSelect: false,
    options: [
      { label: '通过', tone: 'pass' },
      { label: '不通过', tone: 'fail' },
      { label: '待定', tone: 'pending' },
    ],
  });
  assert.equal('detail' in question, false, 'the card must not receive a detail row');
});

test('toQuestion folds the explanation into the title, and only when there is one', () => {
  assert.equal(toQuestion({ type: 'bool', boolLabel: '网关常驻', boolDesc: '接受' }, 0).question,
    '网关常驻 — 接受');
  assert.equal(toQuestion({ label: '标题', detail: '说明' }, 0).question, '标题 — 说明');
  assert.equal(toQuestion({ label: '标题' }, 0).question, '标题');
});

test('detailOf prefers expect, then boolDesc, then detail', () => {
  assert.equal(detailOf({ expect: 'E', boolDesc: 'B', detail: 'D' }), 'E');
  assert.equal(detailOf({ boolDesc: 'B', detail: 'D' }), 'B');
  assert.equal(detailOf({ detail: 'D' }), 'D');
  assert.equal(detailOf({}), '');
});

test('toQuestion carries multiSelect through to the host schema', () => {
  assert.equal(toQuestion({ id: 1, type: 'choice', multiSelect: true, options: [{ t: 'A' }] }, 0).multiSelect, true);
  assert.equal(toQuestion({ id: 2, type: 'confirm' }, 1).multiSelect, false);
});

test('multi_select is accepted as an alias for multiSelect', () => {
  // The host's ask_user_question spells it `multi_select`; accept both so a
  // caller does not lose multi-select by using the other tool's casing.
  assert.equal(toQuestion({ id: 1, type: 'choice', multi_select: true, options: [{ t: 'A' }] }, 0).multiSelect, true);
  assert.equal(toQuestion({ id: 2, type: 'choice', multiSelect: false, multi_select: true, options: [{ t: 'A' }] }, 1).multiSelect, true);
});

test('toQuestion maps bool, scale, choice and text items', () => {
  assert.deepEqual(toQuestion({ type: 'bool', label: '常驻', boolDesc: '接受' }, 0).options,
    [{ label: '是', tone: 'yes' }, { label: '否', tone: 'no' }]);

  const scale = toQuestion({ type: 'scale', label: '评分', min: 2, max: 4 }, 0);
  assert.deepEqual(scale.options, [{ label: '2' }, { label: '3' }, { label: '4' }]);

  const choice = toQuestion({
    type: 'choice',
    label: '接入方式',
    options: [{ v: 'A', t: '直连' }, { v: 'B', t: '转发' }],
  }, 0);
  assert.deepEqual(choice.options, [
    { label: '直连' },
    { label: '转发' },
  ]);

  const text = toQuestion({ type: 'text', label: '描述现象' }, 0);
  assert.equal('options' in text, false);
});

test('toQuestion falls back to confirm for unknown types and truncates long headers', () => {
  assert.ok(Array.isArray(toQuestion({ type: 'nope', label: 'x' }, 0).options));
  const long = toQuestion({ label: 'x', header: 'a'.repeat(80) }, 0).header;
  assert.ok(long.length <= 24, 'header must be truncated');
  assert.ok(long.endsWith('…'));
});

test('normalizeItems rejects empty, non-object and duplicate ids', () => {
  assert.throws(() => normalizeItems([]), /items 不能为空/);
  assert.throws(() => normalizeItems(undefined), /items 不能为空/);
  assert.throws(() => normalizeItems([1]), /必须是对象/);
  assert.throws(() => normalizeItems([{ id: 1 }, { id: '1' }]), /不能重复/);
});

test('normalizeItems rejects ids that cannot round-trip safely', () => {
  assert.throws(() => normalizeItems([{ id: '' }]), /items\[0\].*空字符串/);
  assert.throws(() => normalizeItems([{ id: '   ' }]), /空字符串/);
  assert.throws(() => normalizeItems([{ id: true }]), /必须是字符串或有限数字/);
  assert.throws(() => normalizeItems([{ id: {} }]), /必须是字符串或有限数字/);
  assert.throws(() => normalizeItems([{ id: Number.NaN }]), /有限数字/);
  assert.deepEqual(normalizeItems([{ id: 0 }, { id: ' a ' }]), [{ id: 0 }, { id: ' a ' }]);
});

test('choiceOf tolerates null, undefined and bare-string options', () => {
  const question = toQuestion({ type: 'choice', label: 'x', options: [null, 'B', undefined] }, 0);
  assert.deepEqual(question.options, [{ label: 'B' }]);
  assert.deepEqual(toQuestion({ type: 'choice', options: [] }, 0).options, []);
});

test('choice option notes come from d only; v is a stored value, not a note', () => {
  const withD = toQuestion({ type: 'choice', label: 'x', options: [
    { v: 'A', t: '直连', d: '在本机直接连 18080' },
  ] }, 0);
  assert.deepEqual(withD.options, [{ label: '直连', description: '在本机直接连 18080' }],
    'an explicit d supplies the note');

  // A stored value that happens to be a letter must never surface as a note:
  // the panel already numbers options A/B/C in array order, so showing v= C next
  // to the panel's C read as a second, contradictory numbering (2026-11-14).
  assert.deepEqual(
    toQuestion({ type: 'choice', label: 'x', options: [{ v: 'B', t: '转发' }] }, 0).options,
    [{ label: '转发' }],
    'v is not rendered when d is absent',
  );

  assert.deepEqual(
    toQuestion({ type: 'choice', label: 'x', options: [{ t: '无说明' }] }, 0).options,
    [{ label: '无说明' }],
    'no v and no d means no note at all',
  );

  assert.deepEqual(
    toQuestion({ type: 'choice', label: 'x', options: [{ v: 'C', t: '空说明', d: '   ' }] }, 0).options,
    [{ label: '空说明' }],
    'a blank d is ignored rather than falling back to v',
  );
});

test('a scale range above the cap is rejected with the item index', () => {
  assert.throws(
    () => normalizeItems([{ id: 1, type: 'scale', min: 0, max: 200 }]),
    (error) => error.code === 'BAD_SCALE' && /items\[0\]/.test(error.message) && /100/.test(error.message),
  );
  assert.throws(() => toQuestion({ type: 'scale', min: 1, max: 200 }, 3), /items\[3\]/);
  assert.equal(toQuestion({ type: 'scale', min: 0, max: 99 }, 0).options.length, 100, 'the cap itself is allowed');
});

test('buildRows folds answers and marks blanks as unfilled', () => {
  const items = [
    { id: 1, type: 'confirm', op: 'a' },
    { id: 2, type: 'choice', label: 'b', options: [{ v: 'A', t: 'A' }] },
    { id: 3, type: 'text', label: 'c' },
    { id: 4, type: 'bool', label: 'd' },
  ];
  const rows = buildRows(items, {
    answers: [
      { id: '1', selected: ['通过'] },
      { id: '2', selected: ['A'], custom: ' 选它 ' },
      { id: '3', selected: [], custom: '只写了备注' },
    ],
  });

  assert.equal(rows[0].filled, true);
  assert.equal(rows[0].verdict, '通过');
  assert.equal(rows[1].verdict, 'A');
  assert.equal(rows[1].note, '选它');
  assert.equal(rows[2].verdict, '');
  assert.equal(rows[2].note, '只写了备注');
  assert.equal(rows[2].filled, true);
  assert.equal(rows[3].filled, false);
});

test('buildRows keeps every multi-select label in verdict and selected', () => {
  const rows = buildRows([{ id: 1, type: 'choice', multiSelect: true, label: 'm', options: [{ t: 'A' }] }], {
    answers: [{ id: '1', selected: ['A', 'B'] }],
  });
  assert.equal(rows[0].verdict, 'A、B');
  assert.deepEqual(rows[0].selected, ['A', 'B']);
  assert.equal(rows[0].filled, true);
});

test('buildRows tolerates a missing answer payload', () => {
  const rows = buildRows([{ id: 1, type: 'confirm' }], undefined);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].filled, false);
});

test('buildReport counts filled rows and calls out the blanks', () => {
  const rows = [
    { id: '1', title: 'a', verdict: '通过', note: '', filled: true },
    { id: '2', title: 'b', verdict: '', note: '', filled: false },
    { id: '3', title: 'c', verdict: '', note: '备注', filled: true },
  ];
  const report = buildReport('验收', rows);
  assert.match(report, /【批阅】验收/);
  assert.match(report, /共 3 条 · 已填 2 条 · 未填 1 条/);
  assert.match(report, /未填：2（没填不代表通过，需要单独追问）/);
  assert.match(report, /3\. c → （仅备注） — 备注/);
});

test('cancelledReport states that no verdict exists', () => {
  const report = cancelledReport('验收', '会话中断或已取消');
  assert.match(report, /未获得答复/);
  assert.match(report, /不要把［没答复］当成通过/);
});

test('titleOf falls back to boolLabel before op', () => {
  assert.equal(titleOf({ boolLabel: '接受' }, '1'), '接受');
  assert.equal(titleOf({ boolLabel: '接受', op: 'O' }, '1'), '接受');
  assert.equal(titleOf({ label: 'L', boolLabel: '接受' }, '1'), 'L');
});

test('options without a type are a choice', () => {
  assert.deepEqual(toQuestion({ id: 1, options: [{ t: 'A' }, { t: 'B' }] }, 0).options,
    [{ label: 'A' }, { label: 'B' }]);
  assert.equal(buildRows([{ id: 1, options: [{ t: 'A' }] }], { answers: [] })[0].type, 'choice');
  assert.equal(buildRows([{ id: 2 }], { answers: [] })[0].type, 'confirm', 'still confirm without options');
});

test('an exclusive option keeps its marker through to the panel', () => {
  const question = toQuestion({
    type: 'choice',
    label: 'x',
    options: [{ t: '打 tag' }, { t: '都不做', exclusive: true }, { t: 'none', none: true }],
  }, 0);
  assert.deepEqual(question.options, [
    { label: '打 tag' },
    { label: '都不做', exclusive: true },
    { label: 'none', exclusive: true },
  ]);
});

test('wait_ms is clamped to the floor and the effective call ceiling', () => {
  assert.equal(sliceOf({}), 110_000, 'the default slice is 110 s');
  assert.equal(sliceOf({ wait_ms: 5_000 }), 5_000);
  assert.equal(sliceOf({ wait_ms: 1_000 }), 1_000, 'the documented floor itself is accepted');
  assert.equal(sliceOf({ wait_ms: 100 }), 1_000, 'below the floor is raised to it, not rejected');
  assert.equal(sliceOf({ wait_ms: 300_000 }), 300_000);
  assert.equal(sliceOf({ wait_ms: 999_999 }), 300_000, 'above the ceiling is capped');
  assert.throws(
    () => sliceOf({ wait_ms: 0 }),
    (error) => /最小 1000/.test(error.message) && /max\(300000/.test(error.message),
    'the error names the real floor of 1000 ms',
  );
  assert.throws(
    () => sliceOf({ wait_ms: 'soon' }),
    (error) => /最小 1000/.test(error.message) && /max\(300000/.test(error.message),
  );
});

test('a zero panel timeout means the review waits without a limit', () => {
  assert.equal(liveWaitMs({ timeoutMs: 0 }, 3), Infinity, '0 = no total wait limit');
  assert.deepEqual(clampSlice({ wait_ms: 600_000 }, Infinity), {
    ms: 600_000,
    requestedMs: 600_000,
    clamped: false,
  }, 'an unlimited ceiling accepts the requested wait');
});

test('a missing panel timeout defaults instead of becoming unlimited', () => {
  assert.equal(liveWaitMs(null, 3), 900_000, 'a null panel keeps the default base');
  assert.equal(liveWaitMs({ timeoutMs: null }, 3), 900_000, 'a null timeout is not the 0 = unlimited setting');
});

test('a non-number panel timeout falls back to the default instead of 0 = unlimited (round13-5)', () => {
  for (const timeoutMs of ['0', '', false, NaN, '30000']) {
    assert.equal(liveWaitMs({ timeoutMs }, 3), 900_000, `${String(timeoutMs)} is not a numeric configuration`);
  }
});

test('wait_ms may wait as long as the review itself allows', () => {
  assert.equal(sliceOf({ wait_ms: 900_000 }, 900_000), 900_000, 'a direct call can wait the whole review');
  assert.equal(sliceOf({ wait_ms: 600_000 }, 900_000), 600_000);
  assert.equal(sliceOf({ wait_ms: 1_200_000 }, 900_000), 900_000, 'capped by the review budget');
  assert.equal(sliceOf({ wait_ms: 600_000 }), 300_000, 'without an explicit max the old 5 min ceiling stays');
});

test('clampSlice says when the requested wait was cut', () => {
  assert.deepEqual(clampSlice({ wait_ms: 600_000 }, 300_000), {
    ms: 300_000,
    requestedMs: 600_000,
    clamped: true,
  });
  assert.deepEqual(clampSlice({ wait_ms: 60_000 }, 300_000), {
    ms: 60_000,
    requestedMs: 60_000,
    clamped: false,
  });
  assert.deepEqual(clampSlice({}, 300_000), {
    ms: 110_000,
    requestedMs: null,
    clamped: false,
  });
});

test('pendingReport explains a cut wait instead of silently pretending', () => {
  const text = pendingReport('T', 'br-1', 3, 'zh', 300, { requestedMs: 600_000, actualMs: 300_000, clamped: true });
  assert.match(text, /600/, 'the requested wait is named');
  assert.match(text, /300/, 'the actual wait is named');
});

test('a clamped wait names the effective ceiling and the time actually waited', () => {
  const text = pendingReport('T', 'br-1', 3, 'zh', 5, { requestedMs: 600_000, actualMs: 300_000, clamped: true });
  assert.match(text, /本次调用的等待上限 300 秒/, '300 s is the call ceiling, not necessarily the review total');
  assert.match(text, /实际只等待了 5 秒/, 'the sentence reports the time this call really waited');
  assert.doesNotMatch(text, /review 总等待上限/);
  const english = pendingReport('T', 'br-1', 3, 'en', 5, { requestedMs: 600_000, actualMs: 300_000, clamped: true });
  assert.match(english, /this call's ceiling of 300s/);
  assert.match(english, /actually waited 5s/);
});

test('a configured default slice is still bounded by the call ceiling', () => {
  assert.deepEqual(clampSlice({}, 300_000, 900_000), { ms: 300_000, requestedMs: 900_000, clamped: true });
  assert.deepEqual(clampSlice({}, Infinity, 900_000), { ms: 900_000, requestedMs: null, clamped: false });
});
test('pendingReport reads a clampSlice result whose ceiling is in ms (round13-2)', () => {
  for (const cut of [clampSlice({}, 300_000, 900_000), clampSlice({ wait_ms: 600_000 }, 300_000)]) {
    const text = pendingReport('T', 'br-1', 3, 'zh', 5, cut);
    assert.match(text, /本次调用的等待上限 300 秒/);
    assert.doesNotMatch(text, /NaN/);
  }
  const english = pendingReport('T', 'br-1', 3, 'en', 5, clampSlice({ wait_ms: 600_000 }, 300_000));
  assert.match(english, /ceiling of 300s/);
  assert.doesNotMatch(english, /NaN/);
});
test('A4 a queued review report tells the assistant how many reviews are ahead and asks it to re-check', () => {
  const zh = pendingReport('T', 'br-q', 2, 'zh', 0, null, { queued: true, ahead: 3 });
  assert.match(zh, /前面已有 3 个批阅/);
  assert.match(zh, /重复或错误的批阅/);
  assert.match(zh, /br-q/);
  assert.doesNotMatch(zh, /面板上还有 2 条待作答/);
  const firstLine = zh.split('\n').find((line) => line.trim() !== '' && !line.startsWith('【批阅】'));
  assert.match(firstLine, /前面已有 3 个批阅/, 'the self-check is the first line after the title');
  assert.match(firstLine, /重复或错误的批阅/);
  const en = pendingReport('T', 'br-q', 2, 'en', 0, null, { queued: true, ahead: 3 });
  assert.match(en, /3 review\(s\) are ahead/);
  assert.match(en, /duplicate or mistaken/);
  const active = pendingReport('T', 'br-q', 2, 'zh', 10, null, { queued: false, ahead: 0 });
  assert.match(active, /面板上还有 2 条待作答/);
});
test('A4 batchPendingReport lists every review with its own id, state and queue position', () => {
  const zh = batchPendingReport('一次多组', [
    { review_id: 'br-a', title: '甲组', total: 1, queued: false, queue_ahead: 0 },
    { review_id: 'br-b', title: '乙组', total: 2, queued: true, queue_ahead: 1 },
  ], 'zh');
  assert.match(zh, /【批阅】一次多组（共 2 份不同批阅）/);
  assert.match(zh, /1\. 甲组 → 活动中，共 1 条 · review_id：br-a/);
  assert.match(zh, /2\. 乙组 → 排队中，前面还有 1 个批阅，共 2 条 · review_id：br-b/);
  assert.match(zh, /请逐份续等/);
  const en = batchPendingReport('', [
    { review_id: 'br-a', title: 'A', total: 1, queued: false, queue_ahead: 0 },
    { review_id: 'br-b', title: 'B', total: 2, queued: true, queue_ahead: 1 },
  ], 'en');
  assert.match(en, /Multiple reviews \(2 different reviews\)/);
  assert.match(en, /queued, 1 ahead/);
  assert.match(en, /Resume each review separately/);
});

// The tool description promises that a label reading 都不做/无/none is mutually
// exclusive automatically; that recognition lives in the panel, so pin it there
// through the panel's public submit contract.
test('a bare 无 option label is mutually exclusive automatically', () => {
  const p = new BatchReviewPanel({ timeoutMs: 5_000, unrefTimer: false });
  const { id, promise } = p.begin({ title: 'T', items: [
    { id: '1', multiSelect: true, options: [
      { label: '打 tag' },
      { label: '无' },
      { label: '无说明' },
    ] },
  ] });
  promise.catch(() => {});
  assert.throws(
    () => p.submit({ id, answers: [{ id: '1', selected: ['打 tag', '无'] }] }),
    (error) => error.code === 'CONFLICTING_SELECTION',
    'the whole label 无 cannot sit next to another option',
  );
  // A label that merely starts with 无 is an ordinary option, not the sentinel.
  const received = p.submit({ id, answers: [{ id: '1', selected: ['打 tag', '无说明'] }] });
  assert.equal(received.received, 1);
});

test('waitSlice stops at once when the caller signal aborts and waitHeld releases its waiter', async () => {
  const p = new BatchReviewPanel({ timeoutMs: 5_000, unrefTimer: false });
  const woke = [];
  const agent = { followup: (message) => woke.push(message) };
  const started = p.begin({ title: 'T', items: [{ id: '1', question: 'Q' }], agent });
  started.promise.catch(() => {});
  const controller = new AbortController();
  const waiting = waitHeld(started.review, started.promise, 60_000, controller.signal);
  assert.equal(started.review.waiters, 1);
  controller.abort();
  const outcome = await waiting;
  assert.equal(outcome.time, true);
  assert.equal(outcome.aborted, true);
  assert.equal(started.review.waiters, 0, 'the waiter count is released as soon as the host aborts');
  // With nobody waiting, a submit now wakes the agent. Before the fix the waiter
  // stayed at 1 until the whole slice expired, so no wake was sent (BUG-012).
  p.submit({ id: started.id, answers: [{ id: '1', selected: ['通过'] }] });
  assert.equal(woke.length, 1, 'the submit after an aborted wait wakes the agent');
});

test('waitSlice without a signal keeps its old shape', async () => {
  const p = new BatchReviewPanel({ timeoutMs: 5_000, unrefTimer: false });
  const started = p.begin({ title: 'T', items: [] });
  started.promise.catch(() => {});
  const outcome = await waitSlice(started.promise, 10);
  assert.deepEqual(outcome, { time: true });
  p.cancel({ id: started.id });
});

test('waitSlice returns at once for an already-aborted signal', async () => {
  const controller = new AbortController();
  controller.abort();
  const outcome = await waitSlice(new Promise(() => {}), 60_000, controller.signal);
  assert.deepEqual(outcome, { time: true, aborted: true });
});

test('A28 preambleVisibleFromEvents accepts only visible text before the tool call', () => {
  const message = (content) => [{ type: 'assistant/message', data: { message: { content } } }];
  assert.equal(preambleVisibleFromEvents(message([
    { type: 'reasoning', text: 'thinking only' },
    { type: 'text', text: '请看这一批' },
    { type: 'tool-call', name: 'run_code' },
  ])), true);
  assert.equal(preambleVisibleFromEvents(message([
    { type: 'reasoning', text: 'thinking only' },
    { type: 'tool-call', name: 'run_code' },
  ])), false, 'reasoning is not visible prose');
  assert.equal(preambleVisibleFromEvents(message([
    { type: 'tool-call', name: 'run_code' },
    { type: 'text', text: 'after the call' },
  ])), false, 'text after the tool-call block streams later, not before the panel');
  assert.equal(preambleVisibleFromEvents(message([
    { type: 'text', text: '   ' },
    { type: 'tool-call', name: 'run_code' },
  ])), false);
  assert.equal(preambleVisibleFromEvents(message([{ type: 'text', text: 'final answer, no tool call' }])), null);
  assert.equal(preambleVisibleFromEvents([]), null);
  assert.equal(preambleVisibleFromEvents(null), null);
});
