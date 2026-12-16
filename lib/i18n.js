/**
 * dsh-batch-review — host-side message catalogue.
 *
 * The browser half owns the panel/settings copy through the host's `ctx.locale`
 * dictionaries. The host half has no locale service of its own, so the mounted
 * panel records the language the client reports on every `/state` poll and the
 * tool reads it back here: a review started from an English UI answers with
 * English option labels, errors and report text.
 *
 * All messages are kept in one table so adding a language is a data change, not
 * a code change. `{name}` placeholders are filled by `tr`.
 *
 * @module dsh-batch-review/i18n
 */

/** Language used when nothing has been reported yet (and the fallback table). */
export const DEFAULT_LANG = 'zh';

const ZH = {
  // Tool / validation errors (shown to the agent, surfaced to the user).
  'err.itemsEmpty': 'items 不能为空',
  'err.itemNotObject': 'items[{index}] 必须是对象',
  'err.duplicateId': 'items 的 id 不能重复：{id}',
  'err.idType': 'items[{index}].id 必须是有限数字，收到 {value}',
  'err.idEmpty': 'items[{index}].id 不能是空字符串：空 id 的回答会被静默丢弃',
  'err.idKind': 'items[{index}].id 必须是字符串或有限数字，收到 {kind}',
  'err.tooManyItems': '条目过多：本次 {count} 条，上限 {max} 条。批阅是逐条人工作答的，超过上限建议做分组和拆分',
  'err.scaleTooLarge': 'items[{index}] 的评分选项 {count} 个，超过上限 {max} 个',
  'err.needAgent': 'batch_review 需要一个活的 agent 才能向用户提问',
  'err.delegatedCaller': '子代理不能向用户提问（DELEGATED_CALLER）：请把需要用户决定的问题写入你的最终结果，由父代理交给用户；本次没有创建批阅。',
  'err.proseFirst': '调用 batch_review 前没有先写正文：本次没有创建批阅。请先在回复正文里说明要批阅什么、为什么、重点看哪几条（必须是可见的 text 正文，写在 reasoning 里不算），然后再调用 batch_review。',
  'err.reviewsEmpty': 'reviews 必须是非空数组，每项包含 title 和 items',
  'err.reviewsEntry': 'reviews[{index}] 必须是对象',
  'err.reviewsPanelOffline': 'reviews 一次提交多份批阅需要面板在线；面板不在线时请改用单份的 batch_review，或等面板上线后再试',
  'err.reviewsMixed': 'reviews 不能与 items 同时传；二选一',
  'err.reviewsWithReviewId': 'reviews 不能与 review_id 同时传；发起多份请只传 reviews，续等单份请只传 review_id',
  'err.reviewsDuplicate': 'reviews[{index}] 与前面的条目重复（同一 title 且条目 id、标题相同）；请合并或改写后再提交',
  'err.reviewsNoPersist': 'reviews 模式不支持 persist；请在逐份用 review_id 续等时再传 persist',
  'err.reviewsCapacity': '同会话面板队列容量不足：最多还能接收 {max} 份新批阅，本次请求 {count} 份；请减少份数或先处理已有批阅',
  'err.panelQueueFull': '同一会话的排队已满：最多还能排 {max} 个批阅（不含正在显示的那个）。本次没有创建批阅；请等前面的批阅处理完，或减少一次提交的份数',
  'err.askFailed': '向用户提问失败：{code}',
  'err.panelBusy': '另一次批阅正在进行，请等它结束',
  'err.panelAborted': '批阅已被中止',
  'err.panelTimeout': '面板批阅超时，未获得答复',
  'err.noPendingReview': '没有等待中的批阅（可能已提交或已取消）',
  'err.submitNotObject': '提交内容必须是对象',
  'err.reviewIdMismatch': '批阅 id 不匹配',
  'err.answersNotArray': 'answers 必须是数组',
  'err.conflictingSelection': '互斥选项（如“都不做”/“无”）不能和其他选项同时选中；请取消其中一边后重新提交',
  'err.noEditableConfig': '本插件没有启用可编辑配置',
  'err.configInt': '{key} 必须是 {min}–{max} 之间的整数',
  'err.configBool': '该配置项必须是 true / false',
  'err.badWaitMs': 'wait_ms 必须是正数（毫秒，最小 1000；上限为 max(300000, review 总等待)）',
  'err.reviewUnknown': '没有可续等的批阅：{review_id}（可能已提交、已取消或已超过面板等待上限）；请重新发起 batch_review',
  'err.reviewSession': '批阅 {review_id} 属于另一个会话，不能在本会话续等',

  // Fixed verdict labels for confirm / bool items.
  'option.pass': '通过',
  'option.fail': '不通过',
  'option.pending': '待定',
  'option.yes': '是',
  'option.no': '否',

  // Fallbacks and separators.
  'title.fallback': '第 {id} 条',
  'join.multi': '、',

  // Result report (report_text) and cancellation reasons.
  'report.title': '【批阅】{title}',
  'report.summary': '共 {total} 条 · 已填 {filled} 条',
  'report.summaryOpen': '共 {total} 条 · 已填 {filled} 条 · 未填 {open} 条',
  'report.unfilled': '（未填）',
  'report.noteOnly': '（仅备注）',
  'report.openList': '未填：{ids}（没填不代表通过，需要单独追问）',
  'report.cancelled': '未获得答复：{reason}。本条批阅没有任何结论。',
  'report.cancelledRetry': '需要重新发起 batch_review；不要把［没答复］当成通过。',
  // 分片等待：本片超时不等于失败，批阅还挂在面板上，必须带 review_id 续等。
  'report.pendingWait': '⏳ 面板上还有 {total} 条待作答：本次调用只等待了 {seconds} 秒。批阅仍未完成，也不是通过；已经输入的内容不会丢失。',
  'report.pendingResume': '继续取结果：先记住这个 review_id（{review_id}），再用同一个 id 续等——调用 batch_review 传 {"review_id": "{review_id}"}，不要传 items，也不要重新发这批条目（重发不算续等）。**不要结束本轮对话**：立即继续续等（同一程序内可多次），直到 pending 为 false 或用户明确取消；等待期间不要插入其他工具调用（写文件、查数据都等答案到手后再做）。',
  'report.queuedCheck': '⚠️ 你的批阅正在排队：前面已有 {ahead} 个批阅在等待或占用面板。请先确认：这是重复或错误的批阅吗？如果是，请不要重发同一批条目并告知用户；如果确实需要排队，请保留 review_id（{review_id}），稍后调用 batch_review({"review_id": "{review_id}"}) 续等（不要传 items）。',
  'report.queuedWait': '本次调用只等待了 {seconds} 秒，尚未轮到它显示（本条共 {total} 条）。',
  'report.pendingBudget': '面板总等待 = 等待上限设置值与「每条 1 分钟」取较大值；0 = 无上限。切片是单次调用的等待时长，默认 110 秒（设置 → 插件 → 批阅面板 → 高级设置「单次等待切片」可调），不是 review 总等待；传 wait_ms 只能在其上限内放大，被截断时本报告会写明请求值与实际值。宿主 run_code 预算插件读不到：切片超过程序预算时程序会先被中止。',
  // 面板不可用时的降级横幅：原生卡片一次只显示一题，多条目极易漏答。
  'report.degradedUnmounted': '⚠️ 批阅面板不在线（页面未加载面板或不在会话页），本次已降级为原生卡片：共 {total} 条，卡片一次只显示一题，请逐页检查；未填条目不算通过。',
  'report.degradedUnreachable': '⚠️ 面板在 {seconds} 秒内没有接管（页面可能不在本会话），已降级为原生卡片：共 {total} 条，请逐页检查；未填条目不算通过。',
  'report.degradedBusy': '⚠️ 另一次批阅正占用面板（你可能正在填它），本次已降级为原生卡片：请先完成面板上那次批阅；共 {total} 条，未填条目不算通过。',
  // 面板被占用时降级：原生卡片首题也要说明发生了什么、先做哪一次。
  'card.panelBusy': '⚠️ 面板正被另一个批阅占用，请先完成它：',
  // 面板被占用、但占用者就是本会话自己的批阅：把它的 review_id 还给调用方去续等，不降级。
  'report.panelHeld': '⚠️ 面板正被一条尚未结算的批阅占用（review_id：{review_id}）：本次没有新建批阅，也没有降级为卡片。如果这是你之前发起的批阅，请直接用 batch_review({ "review_id": "{review_id}" }) 续等取回结果，不要重发本批条目；如果是别的批阅，请先完成或取消它。',
  'report.pendingClamped': '注意：本次请求等待 {requested} 秒，超过本次调用的等待上限 {max} 秒，实际只等待了 {actual} 秒。',
  'report.batchTitle': '【批阅】{title}（共 {count} 份不同批阅）',
  'report.batchDefaultTitle': '多份批阅',
  'report.batchLine': '{index}. {title} → {state}，共 {total} 条 · review_id：{review_id}',
  'report.batchActive': '活动中',
  'report.batchQueued': '排队中，前面还有 {ahead} 个批阅',
  'report.batchResume': '请逐份续等：对每份调用 batch_review({"review_id": "<review_id>"})（不要传 items，也不要重新发送 reviews）；同一会话按顺序逐份显示，每份的结论独立返回。',
  // 提交后唤醒：调用方已经不在等（pending 后回合结束）时，把答案叫回来。
  'panel.wake': '批阅 {review_id} 已提交，请调用 batch_review({ review_id: "{review_id}" }) 取回答案并继续。',
  'panel.skipped': '批阅 {review_id} 被跳过：整批作废、没有结论。需要的话请重新发起 batch_review；若你本来就要放弃，忽略本条即可。',
  'cancel.skipped': '用户跳过了本次批阅',
  'cancel.cancelled': '用户取消了本次批阅',
  'cancel.aborted': '会话中断或超时',
  // 面板等待窗口耗尽：最常见的原因是 pending 后没有用 review_id 续等。
  'cancel.panelTimeout': '批阅等待窗口耗尽（常见原因：pending 后没有用 review_id 续等，或调用方停在了旧回合），已填内容未能提交',
};

const EN = {
  'err.itemsEmpty': 'items must not be empty',
  'err.itemNotObject': 'items[{index}] must be an object',
  'err.duplicateId': 'item ids must be unique; duplicate id: {id}',
  'err.idType': 'items[{index}].id must be a finite number, got {value}',
  'err.idEmpty': 'items[{index}].id must not be an empty string: an empty id would silently drop the answer',
  'err.idKind': 'items[{index}].id must be a string or a finite number, got {kind}',
  'err.tooManyItems': 'too many items: {count} (limit {max}). A review is answered by hand one item at a time; split it into groups',
  'err.scaleTooLarge': 'items[{index}] would render {count} scale options; the limit is {max}. Narrow min/max, or use a choice with a few levels.',
  'err.needAgent': 'batch_review needs a live agent to ask the user',
  'err.delegatedCaller': 'A subagent cannot ask the user (DELEGATED_CALLER): include the unresolved question or decision in the child agent\'s final result so the parent agent can ask the user. No review was created.',
  'err.proseFirst': 'No visible prose preceded this batch_review call: no review was created. First write the explanation in the reply body (a visible text block, not reasoning) — what you are asking, why, and what to look at — then call batch_review again.',
  'err.reviewsEmpty': 'reviews must be a non-empty array; each entry needs title (optional) and items',
  'err.reviewsEntry': 'reviews[{index}] must be an object',
  'err.reviewsPanelOffline': 'reviews (several reviews in one call) needs a live panel; when the panel is offline use single batch_review calls, or wait until the panel is online',
  'err.reviewsMixed': 'reviews cannot be combined with items; pass either one',
  'err.reviewsWithReviewId': 'reviews cannot be combined with review_id; pass only reviews to start several, or only review_id to resume one',
  'err.reviewsDuplicate': 'reviews[{index}] duplicates an earlier entry (same title and item ids/labels); merge or change it before submitting',
  'err.reviewsNoPersist': 'reviews mode does not accept persist; pass persist when resuming each review with its review_id',
  'err.reviewsCapacity': 'same-session panel queue is full: at most {max} more review(s) can be accepted, but {count} were requested; reduce the count or finish existing reviews first',
  'err.panelQueueFull': 'the same-session queue is full: at most {max} more review(s) may wait behind the one on screen. No review was created; wait for the queued reviews to finish, or submit fewer at once',
  'err.askFailed': 'asking the user failed: {code}',
  'err.panelBusy': 'another review is already in progress; wait for it to finish',
  'err.panelAborted': 'the review was aborted',
  'err.panelTimeout': 'the panel review timed out without an answer',
  'err.noPendingReview': 'no review is waiting (it may have been submitted or cancelled)',
  'err.submitNotObject': 'the submitted payload must be an object',
  'err.reviewIdMismatch': 'review id mismatch',
  'err.answersNotArray': 'answers must be an array',
  'err.conflictingSelection': 'a mutually exclusive option (such as "none" or "neither") cannot be combined with other options; clear one side and submit again',
  'err.noEditableConfig': 'this plugin has no editable settings',
  'err.configInt': '{key} must be an integer between {min} and {max}',
  'err.configBool': 'this setting must be true or false',
  'err.badWaitMs': 'wait_ms must be a positive number of milliseconds (floor 1000; ceiling = max(300000, the review total wait))',
  'err.reviewUnknown': 'no resumable review {review_id} (it may have been submitted, cancelled, or reached the panel timeout); start a new batch_review',
  'err.reviewSession': 'review {review_id} belongs to another session and cannot be resumed here',

  'option.pass': 'Pass',
  'option.fail': 'Fail',
  'option.pending': 'Pending',
  'option.yes': 'Yes',
  'option.no': 'No',

  // Fallbacks and separators.
  'title.fallback': 'Item {id}',
  'join.multi': ', ',

  'report.title': '[Batch review] {title}',
  'report.summary': '{total} items · {filled} answered',
  'report.summaryOpen': '{total} items · {filled} answered · {open} open',
  'report.unfilled': '(not answered)',
  'report.noteOnly': '(note only)',
  'report.openList': 'Not answered: {ids} (a blank is never a pass; ask again)',
  'report.cancelled': 'No answer was obtained: {reason}. This review produced no verdicts.',
  'report.cancelledRetry': 'Start batch_review again; never treat a missing answer as a pass.',
  // Sliced waiting: an expired slice is not a failure; the review is still on the panel.
  'report.pendingWait': '⏳ {total} items are still open on the panel; this call waited {seconds}s. The review is not finished and not a pass, and nothing already typed is lost.',
  'report.pendingResume': 'Collect the verdicts by keeping this review_id ({review_id}) and resuming with it: call batch_review with {"review_id": "{review_id}"} and no items — never resend these items (a resend is not a resume). **Do not end this turn**: keep resuming with the same id (several times inside one program is fine) until pending is false or the user explicitly cancels; do not interleave other tool calls while waiting (write files or query data after the verdicts arrive).',
  'report.queuedCheck': '⚠️ Your review is queued: {ahead} review(s) are ahead of it on the panel. Check first: is this a duplicate or mistaken review? If so, do not resend these items and tell the user. If it really should queue, keep the review_id ({review_id}) and later resume with batch_review({"review_id": "{review_id}"}) — do not pass items again.',
  'report.queuedWait': 'This call waited only {seconds}s and it is not on screen yet (this batch has {total} items).',
  'report.pendingBudget': 'The total panel wait is the larger of the configured base (15 min by default) and one minute per item; 0 = no limit. A slice is one call\'s wait, 110 s by default (Settings → Plugins → Batch review → Advanced → "Wait slice per call"), not the review total; wait_ms can raise it only inside that ceiling, and a cut request is reported here. The host run_code budget cannot be read by the plugin: a slice above the program budget is never reached because the program is aborted first.',
  // Degradation banners: the native card shows one question per page and large
  // reviews are easy to submit half-answered.
  'report.degradedUnmounted': '⚠️ The review panel is offline (page has no panel, or is not on this session), so this review fell back to the native card: {total} items, one question per page — page through all of them; a blank is never a pass.',
  'report.degradedUnreachable': '⚠️ The panel did not take the review within {seconds}s (the page may not be on this session); fell back to the native card: {total} items, one question per page — page through all of them; a blank is never a pass.',
  'report.degradedBusy': '⚠️ Another review is holding the panel (you may be filling it in now), so this one fell back to the native card: finish that review first; {total} items here, and a blank is never a pass.',
  'card.panelBusy': '⚠️ The panel is held by another review — finish that one first: ',
  'report.panelHeld': '⚠️ The panel is held by a live review that has not settled yet (review_id: {review_id}): this call did not start a new review and did not fall back to cards. If it is the review you started earlier, resume it with batch_review({ "review_id": "{review_id}" }) to collect the verdicts — do not resend these items. If another caller started it, finish or cancel that review first.',
  'report.pendingClamped': 'Note: this call asked to wait {requested}s, above this call\'s ceiling of {max}s, so it actually waited {actual}s.',
  'report.batchTitle': '[Batch review] {title} ({count} different reviews)',
  'report.batchDefaultTitle': 'Multiple reviews',
  'report.batchLine': '{index}. {title} → {state}, {total} items · review_id: {review_id}',
  'report.batchActive': 'active',
  'report.batchQueued': 'queued, {ahead} ahead',
  'report.batchResume': 'Resume each review separately with batch_review({"review_id": "<review_id>"}) — do not pass items and do not resend reviews. Reviews from the same session are shown one at a time in order, each with its own verdicts.',
  // Wake on submit: nobody is waiting (the turn ended after a pending slice).
  'panel.wake': 'Review {review_id} was submitted; call batch_review({ review_id: "{review_id}" }) to collect the verdicts and continue.',
  'panel.skipped': 'Review {review_id} was skipped: the whole batch is void and has no verdicts. Start a new batch_review if you still need the answers; ignore this message if skipping was intended.',
  'cancel.skipped': 'the user skipped this review',
  'cancel.cancelled': 'the user cancelled this review',
  'cancel.aborted': 'the session ended or timed out',
  'cancel.panelTimeout': 'The review wait window expired (usually because a pending call was never resumed with its review_id, or the caller stopped mid-turn); filled answers were not submitted',
};

const CATALOG = { zh: ZH, en: EN };

/**
 * Map a BCP 47-style tag onto a shipped language, or `null` when it names one we
 * do not ship. The `null` is what lets a caller try the next preference (the
 * language the panel reported, then the default) instead of silently switching
 * to the default: folding "unrecognised" into "Chinese" let an invalid `lang`
 * override a panel that was already showing English.
 */
export function matchLang(value) {
  const tag = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (tag.startsWith('en')) return 'en';
  if (tag.startsWith('zh')) return 'zh';
  return null;
}

/**
 * Map a BCP 47-style tag onto a shipped language. Unknown tags fall back to the
 * default rather than throwing: a review must never fail because of a locale.
 */
export function normalizeLang(value) {
  return matchLang(value) ?? DEFAULT_LANG;
}

/** Translate one key, filling `{name}` placeholders from `vars`. */
export function tr(lang, key, vars = {}) {
  const table = CATALOG[normalizeLang(lang)];
  const template = table[key] ?? ZH[key] ?? key;
  // Single pass: a value that itself contains `{name}` must not be re-expanded
  // (user text reaches report_text), and an unknown placeholder stays as written.
  return template.replace(/\{(\w+)\}/g, (whole, name) => (
    Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole
  ));
}

/** Every message key a language ships (used by the tests to keep zh/en in sync). */
export function messageKeys(lang) {
  return Object.keys(CATALOG[normalizeLang(lang)]).sort();
}

/**
 * Build an error that carries a message key instead of a fixed string; the tool
 * turns it into the active language at throw time (`localizeError`). The message
 * is pre-filled in the default language so a direct caller (a test, a helper
 * used outside `execute`) still reads something human.
 */
export function i18nError(key, vars = {}) {
  const error = new Error(tr(DEFAULT_LANG, key, vars));
  error.i18nKey = key;
  error.i18nVars = vars;
  return error;
}

/** Rebuild an `i18nError` in `lang`, preserving `code`, `status` and the cause. */
export function localizeError(error, lang) {
  if (!error || typeof error.i18nKey !== 'string') return error;
  const next = new Error(tr(lang, error.i18nKey, error.i18nVars ?? {}));
  next.code = error.code;
  next.status = error.status;
  next.cause = error;
  return next;
}

/** Fixed verdict buttons for a `confirm` item, in `lang`, each with its tone. */
export function confirmOptions(lang) {
  return [
    { label: tr(lang, 'option.pass'), tone: 'pass' },
    { label: tr(lang, 'option.fail'), tone: 'fail' },
    { label: tr(lang, 'option.pending'), tone: 'pending' },
  ];
}

/** Fixed verdict buttons for a `bool` item, in `lang`, each with its tone. */
export function boolOptions(lang) {
  return [
    { label: tr(lang, 'option.yes'), tone: 'yes' },
    { label: tr(lang, 'option.no'), tone: 'no' },
  ];
}

/** Human label for a cancelled review (`surface: cancelled`). */
export function cancelReasonText(lang, reason) {
  return reason === 'skipped' ? tr(lang, 'cancel.skipped') : tr(lang, 'cancel.cancelled');
}
