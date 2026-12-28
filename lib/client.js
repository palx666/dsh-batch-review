/**
 * dsh-batch-review — client half (browser bundle).
 *
 * One surface: the review panel in `conversation.input.dock`. It polls
 * `GET /api/batch-review/state` and, while a review is waiting, renders the
 * whole batch on one screen — every item with its verdict buttons and its own
 * note field — so a 20-item checklist no longer turns into 20 card pages.
 *
 * The panel is the only thing that polls. If this module is not mounted (or the
 * slot is missing in this composition) nothing polls, the host's panel stays
 * "not available", and `batch_review` falls back to the native card instead of
 * waiting for an answer no UI can send.
 *
 * `window.__ModuleLoader__.load` is the host's client bundling contract; React
 * comes from the browser module table.
 *
 * @module dsh-batch-review/client
 */

window.__ModuleLoader__.load({
  id: 'dsh-batch-review',

  factory(require) {
    const React = require('react');
    const h = React.createElement;

    // ── Copy ────────────────────────────────────────────────────────────────
    // Every piece of visible text goes through `T`. The dictionaries are
    // registered with the host's locale service in `apply`, and `T` reads the
    // active language at call time, so switching the GUI language updates the
    // panel and the settings section without a reload.
    const NS = 'dsh-batch-review';

    const ZH = {
      'panel.title': '批阅',
      'panel.subtitle': '一次问完 · 逐条作答 · 共 {n} 条',
      'panel.slow': '共 {n} 条，逐条作答会很慢；建议改用 Excel 表批量填写（技能里的 build_review.py --format xlsx，状态列已带下拉）。',
      'panel.stat': '已填 {filled} / {total} · 未填不当作通过',
      'panel.ungrouped': '未分组',
      'panel.count': '{n} 条',
      'panel.multi': '多选',
      'panel.note': '备注（可选）',
      'panel.answer': '填写内容',
      'panel.bulk': '全{label}',
      'panel.clear': '清空',
      'panel.skip': '跳过',
      'panel.submit': '提交',
      'panel.collapse': '收起',
      'panel.expand': '展开',
      'panel.resize': '拖动调整高度',
      'panel.submitting': '提交中…',
      'panel.submitFail': '提交失败',
      'panel.stale': '批阅凭证已过期（面板可能重启过），请稍等一秒再点一次；仍失败就重新发起批阅。',
      'panel.warn403': '面板接口拒绝了本页请求（可能是反代/隧道访问：面板只接受回环 Host）— 已退回原生卡片',
      'others.unknown': '另一会话',
      'others.waiting': '{session} 正在等您批阅：{title}（{count} 条）',
      'others.queued': '{session} 的批阅正在排队：{title}（{count} 条，前面还有 {ahead} 条）',
      'others.jump': '前往处理',
      'others.dismiss': '忽略',
      'queue.own': '你的批阅「{title}」正在排队：前面还有 {ahead} 条',
  'panel.warn401': '面板接口返回 401（宿主未认证或会话已过期）— 请刷新页面或重新登录；重试无法恢复',
      'verdict.pass': '通过',
      'verdict.fail': '不通过',
      'verdict.pending': '待定',
      'verdict.yes': '是',
      'verdict.no': '否',
      'settings.title': '批阅面板',
      'settings.intro': '批阅面板的运行时参数。保存后立即生效，并写入 {path}。',
      'settings.file': '配置文件',
      'settings.save': '保存',
      'settings.saving': '保存中…',
      'settings.reset': '重置',
      'settings.resetTitle': '把默认值填入表单；保存后会作为显式设置写盘（覆盖 cordis 层）。若想交还给 cordis 层，请清空对应输入框后保存。',
      'settings.resetNote': '已填入默认值：保存后按显式设置写盘（想交还 cordis 请清空输入框）',
      'settings.advanced': '高级设置',
      'settings.collapse': '收起高级设置',
      'settings.advancedIntro': '以下参数一般不需要改，调整前请确认影响。',
      'settings.loading': '读取配置…',
      'settings.noChange': '没有改动',
      'settings.saved': '已保存，立即生效',
      'settings.saveFail': '保存失败：{message}',
      'settings.range': '（{min}–{max}）',
      'field.panelThreshold.label': '面板阈值',
      'field.panelThreshold.hint': '条目数 ≥ 这个值时走插件面板，否则走原生卡片',
      'field.maxItems.label': '单次条目上限',
      'field.maxItems.hint': '超过直接驳回，要求拆成多批',
      'field.maxQueue.label': '同会话排队上限',
      'field.maxQueue.hint': '同一会话里，除正在显示的批阅外，最多还能排队的批阅数；超过上限直接拒绝，不回退原生卡片。默认 10。',
      'field.panelTimeoutMs.label': '等待上限（分钟）',
      'field.panelTimeoutMs.hint': '等人工作答的最长时间；填 0 = 无上限（不自动超时，可无限期续等）',
      'field.waitSliceMs.label': '单次等待切片（毫秒）',
      'field.waitSliceMs.hint': '一次调用最多等多久就返回 pending、再续等。默认 110000（默认宿主 run_code 预算 120000 留 10 秒收尾）。插件读不到宿主预算，调大前请先把 profile 里 ptc-runtime 的 timeoutMs / maxTimeoutMs 调大；切片超过程序预算时程序会先被中止。',
      'field.virtualThreshold.label': '虚拟滚动阈值',
      'field.virtualThreshold.hint': '条目数超过该值时启用虚拟滚动',
      'field.maxBodyBytes.label': '请求体上限（字节）',
      'field.maxBodyBytes.hint': '大批次提交的体积上限',
      'field.allowExternalPersist.label': '允许把结果存到工作目录之外',
      'field.allowExternalPersist.hint': 'agent 的 persist 参数默认只能写当前工作目录内；开启后允许任意路径。一般保持关闭。',
      'field.injectRoutingRule.label': '注入路由规则到 system prompt',
      'field.injectRoutingRule.hint': '关闭后不再自动注入［凡需用户表态一律用 batch_review］的规则，改由你自己在 AGENTS.md 维护；修改后需重启 DSH 生效。',
    };

    const EN = {
      'panel.title': 'Review',
      'panel.subtitle': 'One batch · answer every item · {n} total',
      'panel.slow': '{n} items is a lot to answer row by row; consider the Excel sheet (build_review.py --format xlsx in the skill — the status column has a dropdown).',
      'panel.stat': 'Filled {filled} / {total} · a blank is never a pass',
      'panel.ungrouped': 'Ungrouped',
      'panel.count': '{n} items',
      'panel.multi': 'multi',
      'panel.note': 'Note (optional)',
      'panel.answer': 'Your answer',
      'panel.bulk': 'All {label}',
      'panel.clear': 'Clear',
      'panel.skip': 'Skip',
      'panel.submit': 'Submit',
      'panel.collapse': 'Collapse',
      'panel.expand': 'Expand',
      'panel.resize': 'Drag to resize',
      'panel.submitting': 'Submitting…',
      'panel.submitFail': 'Submit failed',
      'panel.stale': 'This panel token went stale (the panel may have restarted). Wait a second and click again; if it still fails, start the review again.',
      'panel.warn403': 'The panel routes refused this page (a reverse proxy or tunnel? the panel only accepts a loopback Host) — falling back to the native card',
      'others.unknown': 'Another session',
      'others.waiting': '{session} is waiting for your review: {title} ({count} items)',
      'others.queued': '{session} has a queued review: {title} ({count} items, {ahead} ahead)',
      'others.jump': 'Go to review',
      'others.dismiss': 'Dismiss',
      'queue.own': 'Your review "{title}" is queued: {ahead} ahead',
  'panel.warn401': 'The panel routes answered 401 (host session expired or not signed in) — reload the page or sign in again; retrying cannot recover',
      'verdict.pass': 'Pass',
      'verdict.fail': 'Fail',
      'verdict.pending': 'Pending',
      'verdict.yes': 'Yes',
      'verdict.no': 'No',
      'settings.title': 'Batch review',
      'settings.intro': 'Runtime settings for the review panel. A save takes effect immediately and is written to {path}.',
      'settings.file': 'the config file',
      'settings.save': 'Save',
      'settings.saving': 'Saving…',
      'settings.reset': 'Reset',
      'settings.resetTitle': 'Fills the form with the defaults; saving writes them as explicit settings (overriding the cordis layer). To hand a tunable back to cordis, clear its input and save.',
      'settings.resetNote': 'Defaults filled in: saving writes them as explicit settings (clear an input to hand it back to cordis)',
      'settings.advanced': 'Advanced',
      'settings.collapse': 'Hide advanced',
      'settings.advancedIntro': 'These rarely need changing; check the effect before you touch them.',
      'settings.loading': 'Loading settings…',
      'settings.noChange': 'No changes',
      'settings.saved': 'Saved; applied immediately',
      'settings.saveFail': 'Save failed: {message}',
      'settings.range': ' ({min}–{max})',
      'field.panelThreshold.label': 'Panel threshold',
      'field.panelThreshold.hint': 'At this many items or more the plugin panel is used; below it, the native card',
      'field.maxItems.label': 'Item cap',
      'field.maxItems.hint': 'A larger review is rejected and must be split',
      'field.maxQueue.label': 'Same-session queue limit',
      'field.maxQueue.hint': 'How many more reviews from the same session may wait behind the one on screen. Over the limit is rejected directly, with no native-card fallback. Default 10.',
      'field.panelTimeoutMs.label': 'Timeout (minutes)',
      'field.panelTimeoutMs.hint': 'How long to wait for a human answer; 0 = no limit (never times out, resume indefinitely)',
      'field.waitSliceMs.label': 'Wait slice per call (ms)',
      'field.waitSliceMs.hint': 'How long one call blocks before returning pending for a resume. Default 110000 = the stock 120 s run_code budget minus 10 s. The plugin cannot read the host budget: raise ptc-runtime timeoutMs / maxTimeoutMs in the profile first; a slice above the program budget is never reached because the program is aborted first.',
      'field.virtualThreshold.label': 'Virtual-scroll threshold',
      'field.virtualThreshold.hint': 'Above this many rows the panel lets the browser skip off-screen paint',
      'field.maxBodyBytes.label': 'Request body cap (bytes)',
      'field.maxBodyBytes.hint': 'Size limit for a large submitted batch',
      'field.allowExternalPersist.label': 'Allow persist outside the working directory',
      'field.allowExternalPersist.hint': 'The persist argument may only write inside the process cwd by default; enabling this allows any path. Usually left off.',
      'field.injectRoutingRule.label': 'Inject the routing rule into the system prompt',
      'field.injectRoutingRule.hint': 'When off, the "always answer with batch_review" rule is not injected and you keep it yourself in AGENTS.md; restart DSH to apply.',
    };

    const DICT = { zh: ZH, en: EN };

    function fillText(template, vars) {
      if (vars === undefined || vars === null) return template;
      // Single pass for the same reason as the host `tr`: a filled value must not
      // be re-expanded, and an unknown placeholder stays visible.
      return template.replace(/\{(\w+)\}/g, (whole, name) => (
        Object.prototype.hasOwnProperty.call(vars, name) ? String(vars[name]) : whole
      ));
    }

    /** The plugin context, kept so the optional locale service can be resolved late. */
    let hostCtx = null;
    /** The locale service, once found (null while it is not registered yet). */
    let localeService = null;
    /** Set once the dictionaries are registered; also retried when the service appears late. */
    let pendingRegister = null;

    /**
     * Resolve the optional locale service, retrying on later calls.
     *
     * The client refuses `ctx.locale` without an `inject` declaration, and the
     * service may not exist yet when this plugin applies, so it is read through
     * `ctx.get('locale')` and cached once available. A late service also gets the
     * dictionaries it missed.
     */
    function resolveLocaleService() {
      if (localeService !== null) return localeService;
      try {
        const svc = hostCtx !== null && typeof hostCtx.get === 'function'
          ? hostCtx.get('locale') ?? null
          : null;
        if (svc !== null) {
          localeService = svc;
          try {
            pendingRegister?.();
          } catch {
            /* registration problems must not break rendering */
          }
        }
      } catch {
        /* not registered yet */
      }
      return localeService;
    }

    /** Unwrap Cordis's tracing proxy so a service method keeps its real `this`. */
    function plainService(service) {
      try {
        const original = service?.[Symbol.for('cordis.original')];
        return original === undefined ? service : original;
      } catch {
        return service;
      }
    }

    /**
     * A4: jump to the session that owns a waiting review.
     *
     * `uiWorkspace.openSession(id)` is the host's own navigation entry (the one
     * the session list and schedule links use). It is read optionally through
     * ctx.get so a composition without the service keeps the panel working and
     * the notice's button simply does nothing. The service can throw when the
     * target is gone — catch it here instead of breaking the dock.
     */
    function openSessionById(target) {
      if (typeof target !== 'string' || target === '') return false;
      try {
        const workspace = plainService(hostCtx !== null && typeof hostCtx.get === 'function'
          ? hostCtx.get('uiWorkspace') ?? null
          : null);
        if (workspace !== null && typeof workspace.openSession === 'function') {
          workspace.openSession(target);
          return true;
        }
      } catch (error) {
        try { console.warn('[dsh-batch-review] openSession failed:', error); } catch { /* ignore */ }
      }
      return false;
    }

    /** Human name of another session from the host session list, or '' if unknown. */
    function sessionDisplayName(sessionId) {
      try {
        const sessions = plainService(hostCtx !== null && typeof hostCtx.get === 'function'
          ? hostCtx.get('sessions') ?? null
          : null);
        const list = sessions && typeof sessions.list?.getSnapshot === 'function'
          ? sessions.list.getSnapshot()
          : null;
        const row = list && list.byId ? list.byId[sessionId] : null;
        const title = row && typeof row.displayTitle === 'string' ? row.displayTitle.trim() : '';
        if (title !== '') return title;
      } catch {
        /* the session list is optional; the notice still has a generic name */
      }
      return '';
    }

    /**
     * Keys saved by older clients: session + creation time + optional sequence
     * + title. A rebuilt client and an older host can disagree on created_seq,
     * which is exactly how an ignored notice used to come back (BUG-016). Kept
     * only so existing dismissals survive the upgrade.
     */
    function legacyNoticeKeys(entry) {
      if (entry === null || typeof entry !== 'object') return [];
      const head = [String(entry.session_id ?? ''), String(entry.created_at ?? '')];
      return [
        [...head, String(entry.created_seq ?? ''), String(entry.title ?? '')].join('|'),
        [...head, String(entry.title ?? '')].join('|'),
      ];
    }

    /** Identity used to remember an ignored cross-session notice. */
    function noticeKey(entry) {
      if (entry === null || typeof entry !== 'object') return '';
      const reviewId = typeof entry.review_id === 'string' ? entry.review_id.trim() : '';
      if (reviewId !== '') return 'review:' + reviewId;
      // Compatibility with a notice from an older host that sends no review_id.
      return legacyNoticeKeys(entry)[0];
    }

    /** Parse a notice time; missing values sort as the oldest. */
    function noticeTime(entry) {
      const at = Date.parse(String(entry?.created_at ?? ''));
      return Number.isFinite(at) ? at : 0;
    }

    /**
     * A4 polish: put the session's own queue notes and cross-session notices
     * into one chronological list. The newest sits on top; read from the
     * bottom up, the notices are in time order.
     */
    function orderedNoticeEntries(ownQueued, waitingOthers) {
      const rows = [];
      const add = (kind, list) => {
        if (!Array.isArray(list)) return;
        for (const entry of list) {
          if (entry === null || typeof entry !== 'object') continue;
          if (kind === 'other' && (typeof entry.session_id !== 'string' || entry.session_id === '')) continue;
          rows.push({ kind, entry, at: noticeTime(entry) });
        }
      };
      add('own', ownQueued);
      add('other', waitingOthers);
      rows.sort((a, b) => (b.at - a.at) || ((Number(b.entry.created_seq) || 0) - (Number(a.entry.created_seq) || 0)));
      return rows;
    }

    /** Merge both notice kinds, newest first, minus the dismissed other-session cards. */
    function visibleNoticeEntries(ownQueued, waitingOthers, dismissed) {
      const ignored = dismissed instanceof Set ? dismissed : new Set(Array.isArray(dismissed) ? dismissed : []);
      return orderedNoticeEntries(ownQueued, waitingOthers).filter(({ kind, entry }) => {
        if (kind !== 'other') return true;
        if (ignored.has(noticeKey(entry))) return false;
        // Ignored with the old fields before the upgrade: still honour it.
        return !legacyNoticeKeys(entry).some((legacy) => ignored.has(legacy));
      });
    }

    /**
     * Active language as the document advertises it (`<html lang>`).
     *
     * The host locale service keeps this attribute in sync with the active
     * snapshot, and it is readable even when the panel mounted before the
     * service existed — the case where reading the snapshot alone used to pin
     * the panel to Chinese while the rest of the UI was English.
     */
    function documentLang() {
      try {
        const root = typeof document !== 'undefined' && document !== null ? document.documentElement : null;
        return root !== null && typeof root.lang === 'string' ? root.lang : '';
      } catch {
        return '';
      }
    }

    /** Active UI language tag: the document first, then the locale service. */
    function activeLang() {
      try {
        const fromDocument = documentLang();
        if (fromDocument !== '') return fromDocument;
        const snapshot = resolveLocaleService()?.getSnapshot?.();
        const active = snapshot && typeof snapshot.active === 'string' ? snapshot.active : '';
        return active === '' ? 'zh' : active;
      } catch {
        return 'zh';
      }
    }

    /** Map an arbitrary BCP 47-style tag onto a shipped language. */
    function pickLang(tag) {
      return String(tag).toLowerCase().startsWith('en') ? 'en' : 'zh';
    }

    /**
     * Translate one key in the active UI language.
     *
     * Reads the shipped dictionary directly rather than through a bound
     * translator, so the panel follows a language switch even when the host's
     * dictionary registration is unavailable.
     */
    function T(key, vars) {
      const table = DICT[pickLang(activeLang())] ?? ZH;
      return fillText(table[key] ?? ZH[key] ?? key, vars);
    }

    /** Active language reported to the host on every poll (`?locale=`). */
    function currentLang() {
      return pickLang(activeLang());
    }

    /**
     * Re-render a panel when the UI language changes.
     *
     * `T` reads the active locale at render time, so the component only needs a
     * reason to render again; the locale service's subscription supplies it.
     * Without a service this is a no-op.
     */
    function useLocaleTick() {
      const [, setTick] = React.useState(0);
      React.useEffect(() => {
        let dispose = null;
        try {
          dispose = localeService?.subscribe?.(() => setTick((count) => count + 1)) ?? null;
        } catch {
          dispose = null;
        }
        // The panel can mount before the locale service exists, so the snapshot
        // subscription above may be a no-op; `<html lang>` is written by the
        // locale service regardless, and observing it re-renders on a switch.
        let observer = null;
        try {
          if (typeof MutationObserver !== 'undefined' && typeof document !== 'undefined' && document !== null) {
            observer = new MutationObserver(() => setTick((count) => count + 1));
            observer.observe(document.documentElement, { attributes: true, attributeFilter: ['lang'] });
          }
        } catch {
          try {
            observer?.disconnect();
          } catch {
            /* nothing to disconnect */
          }
          observer = null;
        }
        return () => {
          try {
            if (typeof dispose === 'function') dispose();
          } catch {
            /* already disposed */
          }
          try {
            observer?.disconnect();
          } catch {
            /* already disconnected */
          }
        };
      }, []);
    }

    const PANEL_ID = 'batch-review-panel';
    // Root-absolute on purpose: a document URL with path segments would otherwise
    // resolve the route under that path and the panel would silently fall back.
    const ROUTE = '/api/batch-review/';
    const POLL_IDLE_MS = 2500;
    const POLL_WAIT_MS = 1500;
    const REQUEST_TIMEOUT_MS = 8000;

    const CSS = `
.brx-card{width:100%;max-width:var(--dsh-chat-content-width);box-sizing:border-box;
  border:1px solid var(--dsw-alias-border-l2);border-radius:var(--dsw-radius-xl);
  background:var(--dsw-specific-input-major);color:var(--dsw-alias-label-primary);
  box-shadow:var(--dsw-elevation-panel);display:flex;flex-direction:column;position:relative;
  max-height:min(62vh,560px);overflow:hidden;margin:0 auto}
.brx-hd{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;
  padding:14px 16px 10px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.brx-toggle{align-self:flex-start;flex:0 0 auto;box-sizing:border-box;min-height:34px;
  margin:0;padding:0 12px;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;
  background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;
  font-size:14px;line-height:1;cursor:pointer;white-space:nowrap}
.brx-toggle:hover{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-primary)}
.brx-toggle-i{display:inline-block;margin-right:5px;font-size:14px;line-height:1;vertical-align:0}
.brx-card.collapsed .brx-list,.brx-card.collapsed .brx-hint,.brx-card.collapsed .brx-ft{display:none}
.brx-title{margin:0;font-size:16px;font-weight:500;line-height:22px}
.brx-sub{margin:4px 0 0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.brx-hint{margin:8px 16px 0;padding:8px 10px;border-radius:8px;font-size:12px;line-height:18px;
  background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-secondary)}
.brx-progress-row{display:flex;align-items:center;gap:10px;padding:0 16px 10px}
.brx-progress-row .brx-stat{flex:0 0 auto;white-space:nowrap}
.brx-progress{flex:1 1 auto;min-width:80px;height:6px;border-radius:4px;background:var(--dsw-alias-border-l2);overflow:hidden}
.brx-progress i{display:block;height:100%;background:var(--dsw-alias-state-business-primary);transition:width .15s}
.brx-list{overflow-y:auto;padding:6px 8px;display:flex;flex-direction:column;gap:2px;flex:1 1 auto;min-height:0}
.brx-group{margin:4px 0 2px}
.brx-group-hd{display:flex;align-items:center;justify-content:flex-start;gap:12px;
  padding:4px 10px 2px;font-size:14px;line-height:22px;color:var(--dsw-alias-label-tertiary)}
.brx-group-hd b{font-weight:600;color:var(--dsw-alias-label-primary);margin-right:6px}
.brx-group-acts{display:flex;gap:4px}
.brx-row{padding:10px 10px 8px;border-radius:var(--dsw-radius-md);border:1px solid transparent}
.brx-row:hover{background:var(--dsw-alias-interactive-bg-hover)}
.brx-row-t{display:flex;gap:8px;align-items:baseline;font-size:14px;line-height:22px}
.brx-multi{margin-left:6px;padding:0 5px;border-radius:4px;background:var(--dsw-alias-bg-overlay);
  color:var(--dsw-alias-label-tertiary);font-size:10px;line-height:16px;align-self:center}
.brx-num{flex:0 0 auto;min-width:20px;text-align:right;color:var(--dsw-alias-label-tertiary);font-size:12px}
.brx-detail{margin:2px 0 0 28px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.brx-line{display:flex;flex-wrap:wrap;align-items:center;gap:6px;margin:8px 0 0 28px}
.brx-acts{display:flex;flex-wrap:wrap;gap:4px;margin:0;flex:0 1 auto;min-width:0;max-width:100%}
.brx-btn{box-sizing:border-box;min-height:34px;padding:0 12px;border-radius:6px;cursor:pointer;
  border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);
  font:inherit;font-size:14px;line-height:1;white-space:nowrap;flex:0 0 auto}
.brx-btn.sm{min-height:26px;padding:0 9px;font-size:12px}
.brx-btn:hover{background:var(--dsw-alias-interactive-bg-hover)}
.brx-btn.on{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
.brx-btn.pass.on{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.brx-btn.fail.on{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.brx-opt-btn{white-space:normal;overflow-wrap:anywhere;flex:0 1 auto;min-width:0;max-width:100%;
  padding-top:7px;padding-bottom:7px;line-height:20px;text-align:left}
.brx-opts{display:flex;flex-direction:column;gap:4px;flex:1 1 100%;min-width:0}
.brx-opt{display:flex;flex-direction:row;align-items:baseline;flex-wrap:wrap;gap:2px 8px;
  width:100%;box-sizing:border-box;
  padding:7px 10px;border-radius:6px;cursor:pointer;text-align:left;
  border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);
  font:inherit;font-size:14px;line-height:20px}
.brx-opt:hover{background:var(--dsw-alias-interactive-bg-hover)}
.brx-opt.on{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}
.brx-opt.pass.on{border-color:var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary)}
.brx-opt.fail.on{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary)}
.brx-opt-t{font-size:14px;line-height:20px;flex:0 1 auto;min-width:0;max-width:100%;overflow-wrap:anywhere}
.brx-opt-d{font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary);flex:1 1 auto;min-width:0;overflow-wrap:anywhere}
.brx-opt.on .brx-opt-d{color:inherit;opacity:.85}
.brx-note{box-sizing:border-box;flex:1 1 160px;min-width:120px;min-height:34px;margin:0;
  padding:7px 10px;border-radius:6px;border:1px solid var(--dsw-alias-border-l1);
  background:var(--dsw-alias-bg-module-platform);color:inherit;font:inherit;font-size:14px;line-height:24px;resize:vertical}
.brx-note:focus{outline:none;border-color:var(--dsw-alias-state-business-primary)}
.brx-ft{display:flex;align-items:center;justify-content:space-between;gap:12px;
  padding:10px 14px;border-top:1px solid var(--dsw-alias-border-l1)}
.brx-grip{position:absolute;left:0;right:0;top:0;height:12px;cursor:ns-resize;touch-action:none;z-index:2;
  display:flex;align-items:center;justify-content:center}
.brx-grip::after{content:'';width:30%;min-width:84px;max-width:260px;height:3px;border-radius:2px;
  background:var(--dsw-alias-border-l2);opacity:0;transition:opacity .12s,background .12s,height .12s}
.brx-card:hover .brx-grip::after,.brx-grip:hover::after{opacity:1}
.brx-card.collapsed .brx-grip{display:none}
.brx-stat{font-size:12px;color:var(--dsw-alias-label-secondary)}
.brx-err{color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;padding:0 16px 8px}
.brx-auth{color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;padding:8px 16px;border:1px solid var(--dsw-alias-state-error-primary);border-radius:8px}
.brx-notices{display:flex;flex-direction:column;gap:6px;width:100%;max-width:var(--dsh-chat-content-width);margin:0 auto 8px;box-sizing:border-box}
.brx-other,.brx-queue-note{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 12px;border-radius:8px;font-size:13px;line-height:20px;box-sizing:border-box}
.brx-other{background:var(--dsw-alias-bg-overlay);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-primary)}
.brx-queue-note{background:var(--dsw-alias-bg-overlay);border:1px dashed var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary)}
.brx-other-t{flex:1 1 auto;min-width:0}
.brx-other-actions{display:flex;align-items:center;gap:6px;flex:0 0 auto}
.brx-list.virtual{display:block;gap:0}
.brx-list.virtual .brx-group-hd,.brx-list.virtual .brx-row{content-visibility:auto;contain-intrinsic-size:auto 82px}
.brx-set{padding:12px 14px;display:flex;flex-direction:column;gap:10px;max-width:720px}
.brx-set-hd{margin:0;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.brx-set-row{display:flex;align-items:center;gap:10px;flex-wrap:wrap}
.brx-set-k{flex:0 0 170px;font-size:14px;line-height:20px}
.brx-set-in{width:130px;box-sizing:border-box;padding:6px 8px;border-radius:6px;
  border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-module-platform);
  color:inherit;font:inherit;font-size:14px}
.brx-set-d{flex:1 1 220px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-tertiary)}
.brx-set-ft{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding-top:4px}
.brx-set-note{margin-right:auto;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.brx-set-toggle{align-self:flex-start;margin:2px 0 0;padding:0;border:0;background:none;cursor:pointer;
  color:var(--dsw-alias-state-business-primary);font:inherit;font-size:13px;line-height:20px}
.brx-set-toggle:hover{text-decoration:underline}
.brx-set-adv{display:flex;flex-direction:column;gap:10px;padding:10px 12px;border-radius:8px;
  border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay)}
.brx-plugin-settings{display:flex;flex-direction:column;gap:8px;padding:0 0 4px}
.brx-plugin-settings-hd{font-size:14px;line-height:20px;font-weight:600;color:var(--dsw-alias-label-primary)}
.brx-plugin-settings .brx-set{padding:0;max-width:none}
`;

    function installStyles() {
      const existing = document.getElementById('dsh-batch-review-css');
      if (existing !== null) existing.remove();
      const tag = document.createElement('style');
      tag.id = 'dsh-batch-review-css';
      tag.dataset.plugin = 'dsh-batch-review';
      tag.textContent = CSS;
      document.head.appendChild(tag);
      return () => tag.remove();
    }

    /**
     * Submit token, handed out by `GET /state` on every poll. POSTs must echo it
     * or the host answers 403: a cross-origin page can read neither the token nor
     * the answers, so it cannot forge a verdict even if it finds the endpoint.
     */
    let submitToken = '';
    let warnedMissingRoute = false;
    let warnedHostRejected = false;
    let warnedUnauthorized = false;
    // Page-visible 401 flag: polled by the dock slot even when no review is on
    // screen (the panel component returns null then, so its local error state
    // could never show the hint — the audit's P2). Cleared by any 2xx answer.
    let unauthorizedNotice = false;
    const unauthorizedWatchers = new Set();
    function setUnauthorizedNotice(value) {
      if (unauthorizedNotice === value) return;
      unauthorizedNotice = value;
      for (const watcher of unauthorizedWatchers) {
        try { watcher(value); } catch { /* a watcher must not break a request */ }
      }
    }

    async function request(name, init) {
      if (typeof fetch !== 'function') throw new Error('fetch unavailable');
      const base = document.baseURI ?? document.location?.href ?? '/';
      const url = new URL(ROUTE + name, base).toString();
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller === null ? null : setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      const headers = { ...(init && init.headers) };
      // The token rides every request once it is known: `GET /config` is
      // token-gated too, not just the POSTs, and a settings visit can be the
      // first request the page makes.
      if (submitToken !== '') headers['x-batch-review-token'] = submitToken;
      try {
        const response = await fetch(url, {
          cache: 'no-store',
          credentials: 'same-origin',
          ...init,
          headers,
          signal: controller?.signal,
        });
        const text = await response.text();
        if (response.status === 404 && !warnedMissingRoute) {
          warnedMissingRoute = true;
          console.warn('[dsh-batch-review] panel routes are unreachable at ' + url
            + ' — falling back to the native card');
        }
        const body = text === '' ? {} : JSON.parse(text);
        // `GET /state` hands out the current token; remember it here so the
        // settings section can authenticate without waiting for a panel poll.
        if (typeof body.token === 'string' && body.token !== '') submitToken = body.token;
        if (response.status === 401) {
          // 401 = the host refused the request as unauthenticated (session expired
          // or not signed in). Retrying cannot fix it, so say it once instead of
          // failing silently on every poll.
          if (!warnedUnauthorized) {
            warnedUnauthorized = true;
            console.warn('[dsh-batch-review] ' + T('panel.warn401'));
          }
          // Also visible on the page itself: a console line is invisible to
          // whoever is looking at the panel.
          setUnauthorizedNotice(true);
          const error = new Error(body?.error ?? 'HTTP 401');
          error.code = 'UNAUTHORIZED';
          throw error;
        }
        if (response.status === 403) {
          // A 403 is two things: a submit token that outlived its panel (host
          // restart), or a request the panel routes refuse because the Host is not
          // loopback — a reverse proxy or tunnel. The panel has no way to tell them
          // apart, so say the second one once: without it "the panel never
          // appears" is undiagnosable on a proxied GUI.
          if (!warnedHostRejected) {
            warnedHostRejected = true;
            console.warn('[dsh-batch-review] ' + T('panel.warn403'));
          }
          // The token outlived its panel (host restart): forget it and let the
          // next poll pick up the current one; the panel shows a retry hint.
          submitToken = '';
          const error = new Error(body?.error ?? 'HTTP 403');
          error.code = 'STALE_TOKEN';
          throw error;
        }
        if (!response.ok && body?.ok !== true) throw new Error(body?.error ?? 'HTTP ' + response.status);
        // Any accepted answer means the host session works again: drop the
        // page hint and re-arm the one-time console warning for a later expiry.
        if (response.ok) {
          warnedUnauthorized = false;
          setUnauthorizedNotice(false);
        }
        return body;
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    }

    /**
     * The Settings page saves a patch, never the whole draft. Posting every key
     * used to bake the resolved values (defaults + cordis) into the settings
     * file, which sits above the cordis layer and silently froze it. `null` means
     * "drop the stored override" and is only sent when one actually existed.
     *
     * Pure and module-level so the test suite can lock the three cases
     * (changed / cleared / untouched) without a DOM.
     */
    function buildPatch(draft, baseline) {
      const patch = {};
      for (const key of Object.keys(draft)) {
        const value = draft[key];
        if (value === null) {
          if (baseline[key] !== undefined) patch[key] = null;
        } else if (value !== baseline[key]) {
          patch[key] = value;
        }
      }
      return patch;
    }

    /**
     * Buttons for one item come from its `options`, not from a `type` field: the
     * host maps items to `AskUserQuestionItem` before the panel sees them, and
     * that shape only carries `options` (text items have none).
     */
    /**
     * Tone of a fixed verdict option. The host tags its own options with `tone`;
     * a legacy host (or a caller-written option set) sends only a label, so fall
     * back to the shipped wording — Chinese first, because that is what older
     * hosts emit.
     */
    function toneFromLabel(label) {
      switch (label) {
        case '通过':
        case 'Pass':
          return 'pass';
        case '不通过':
        case 'Fail':
          return 'fail';
        case '待定':
        case '未测':
        case 'Pending':
          return 'pending';
        case '是':
        case 'Yes':
          return 'yes';
        case '否':
        case 'No':
          return 'no';
        default:
          return 'choice';
      }
    }

    /**
     * Display text for one verdict option.
     *
     * The fixed verdict/bool tones ship in the language the review was *started*
     * with (`panel.locale` at call time), so a review started before the panel
     * reported a language keeps Chinese labels even after the UI switches.
     * Rendering through the active UI language fixes that without touching the
     * submitted value, which stays `option.label`.
     *
     * @param tone - tone tagged by the host (or inferred from the label).
     * @param fallback - the original label, used for caller-supplied choices.
     * @returns the text to render on the button.
     */
    function verdictText(tone, fallback) {
      switch (tone) {
        case 'pass':
          return T('verdict.pass');
        case 'fail':
          return T('verdict.fail');
        case 'pending':
          return T('verdict.pending');
        case 'yes':
          return T('verdict.yes');
        case 'no':
          return T('verdict.no');
        default:
          return fallback;
      }
    }

    /** Class for a no-note option; `brx-opt-btn` lets its own text wrap when narrow. */
    function optionButtonClass(tone, selected) {
      return 'brx-btn brx-opt-btn ' + tone + (selected ? ' on' : '');
    }

    // The panel's height is user-resizable from the grip at its bottom edge. This
    // helper owns the clamp so the pointer path and the keyboard path agree, and
    // so a stored height cannot push the card past most of the viewport.
    const PANEL_MIN_HEIGHT = 220;
    const PANEL_MAX_VIEWPORT = 0.9;

    /**
     * Filled / unfilled numbers for the panel progress row: one source for the
     * bar width, the count beside it and the ARIA values, so they cannot drift.
     */
    function progressUi(filled, total) {
      const all = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0;
      const done = Math.min(all, Math.max(0, Number.isFinite(filled) ? Math.floor(filled) : 0));
      return { filled: done, total: all, unfilled: all - done, percent: all === 0 ? 0 : Math.round((done / all) * 100) };
    }

    function clampPanelHeight(value, viewport = globalThis.innerHeight) {
      const viewH = Number.isFinite(viewport) && viewport > 0 ? viewport : 720;
      const max = Math.max(PANEL_MIN_HEIGHT, Math.round(viewH * PANEL_MAX_VIEWPORT));
      const n = Number(value);
      if (!Number.isFinite(n)) return PANEL_MIN_HEIGHT;
      return Math.min(max, Math.max(PANEL_MIN_HEIGHT, Math.round(n)));
    }

    /**
     * The collapsed panel keeps its title, progress bar and the filled count, and
     * hides the list plus the footer; a new review always starts expanded. One
     * helper so the card class, the label and `aria-expanded` cannot disagree.
     */
    function collapseUi(collapsed) {
      const folded = collapsed === true;
      return {
        collapsed: folded,
        cardClass: folded ? 'brx-card collapsed' : 'brx-card',
        // A character icon rides beside the label: ▾ collapses (down = fold),
        // ▴ expands (up = unfold).
        icon: folded ? '▴' : '▾',
        label: folded ? T('panel.expand') : T('panel.collapse'),
        expanded: !folded,
      };
    }

    /**
     * A label that reads as "none of these" is mutually exclusive in a multi-select:
     * picking it clears every other option, and picking another clears it. The host
     * may also mark any option explicitly with `exclusive`/`none`.
     */
    function exclusiveLabel(label) {
      const normalized = String(label).replace(/\s+/g, '').toLowerCase();
      // Whole-label match only: "无说明" is a normal option, a bare "无" is not.
      return normalized === '都不做' || normalized === '都不要' || normalized === '全都不做' ||
        normalized === '无' || normalized === 'none' || normalized === 'neither' ||
        normalized === 'noaction';
    }

    function verdictsOf(item) {
      const options = Array.isArray(item.options) ? item.options : [];
      return options.map((option) => {
        const label = String(option.label ?? '');
        // The host carries the note in `description`; items without one keep the
        // compact inline button row, items with one stack label + note.
        const note = typeof option.description === 'string' ? option.description : '';
        // The host tags the fixed verdict/bool sets with a `tone`; anything else
        // is a caller-supplied choice. Judging by the label text alone stopped
        // working the moment the labels were translated, hence the fallback.
        const tone = typeof option.tone === 'string' ? option.tone : toneFromLabel(label);
        const exclusive = option.exclusive === true || option.none === true || exclusiveLabel(label);
        return { label, tone, note, exclusive };
      });
    }

    /** Choice options get A/B/C prefixes; fixed verdict/bool/scale sets do not. */
    function isChoiceSet(options) {
      const labels = options.map((option) => String(option.label ?? ''));
      const tones = options.map((option) => (
        typeof option.tone === 'string' ? option.tone : toneFromLabel(String(option.label ?? ''))
      ));
      const everyTone = (allowed) =>
        tones.length > 0 && tones.every((tone) => allowed.includes(tone));
      if (everyTone(['pass', 'fail', 'pending', 'skip'])) return false;
      if (everyTone(['yes', 'no'])) return false;
      return !labels.every((label) => /^\d+$/.test(label));
    }

    // The dock unmounts when the user opens Settings, switches pages or switches
    // sessions. A component-local draft would drop every click, and one shared
    // draft slot was overwritten as soon as another session showed its own
    // review (A4 review: "切换后已填写的被清空了"). Keep one draft per review
    // id and mirror the map into sessionStorage so a page reload restores it too.
    const DRAFT_KEY = 'dsh-batch-review:draft';
    const DRAFT_LIMIT = 20;
    let draftLimit = DRAFT_LIMIT;

    /** At least 20 drafts; a larger queue setting raises the per-tab budget to match. */
    function draftLimitForQueue(maxQueue) {
      return Number.isInteger(maxQueue) && maxQueue >= 0
        ? Math.max(DRAFT_LIMIT, maxQueue + 1)
        : DRAFT_LIMIT;
    }

    function noteQueueLimit(maxQueue) {
      draftLimit = draftLimitForQueue(maxQueue);
      return draftLimit;
    }

    const draftStore = (() => {
      try {
        const raw = globalThis.sessionStorage?.getItem(DRAFT_KEY);
        const parsed = raw === undefined || raw === null ? null : JSON.parse(raw);
        if (parsed !== null && typeof parsed === 'object') {
          // Current shape: { drafts: { [reviewId]: draft } }. Migrate the old
          // single-record shape { id, draft } instead of dropping its content.
          if (parsed.drafts !== null && typeof parsed.drafts === 'object' && !Array.isArray(parsed.drafts)) {
            const drafts = {};
            for (const [id, draft] of Object.entries(parsed.drafts)) {
              if (draft !== null && typeof draft === 'object' && !Array.isArray(draft)) drafts[id] = draft;
            }
            return { drafts };
          }
          if (typeof parsed.id === 'string' && parsed.id !== '') {
            return { drafts: { [parsed.id]: parsed.draft ?? {} } };
          }
        }
      } catch {
        /* storage unavailable or corrupt: start empty */
      }
      return { drafts: {} };
    })();

    function saveDraftStore() {
      try {
        globalThis.sessionStorage?.setItem(DRAFT_KEY, JSON.stringify(draftStore));
      } catch {
        /* storage unavailable: the in-memory copy still works */
      }
    }

    /** Draft for one review id; every live review / session keeps its own object. */
    function draftFor(id) {
      const stored = draftStore.drafts[id];
      return stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
    }

    function saveDraftFor(id, draft) {
      if (typeof id !== 'string' || id === '') return;
      // Re-insert so the most recently used draft is last and pruned last.
      delete draftStore.drafts[id];
      draftStore.drafts[id] = draft;
      const ids = Object.keys(draftStore.drafts);
      while (ids.length > draftLimit) delete draftStore.drafts[ids.shift()];
      saveDraftStore();
    }

    function dropDraftFor(id) {
      if (typeof id !== 'string' || id === '') return;
      if (Object.prototype.hasOwnProperty.call(draftStore.drafts, id)) {
        delete draftStore.drafts[id];
        saveDraftStore();
      }
    }

    // BUG-016: an ignored notice belongs to a review, not to one render of the
    // dock. The set lives for the whole client module (Settings → back unmounts
    // and remounts ReviewPanel), is mirrored to sessionStorage for a reload, and
    // is hydrated once from whatever an older version saved.
    const DISMISSED_KEY = 'dsh-batch-review:notices-dismissed';
    const DISMISSED_LIMIT = 100;
    const dismissedNoticeKeys = new Set();
    const dismissedWatchers = new Set();
    let dismissedHydrated = false;
    function loadDismissedKeys() {
      try {
        const raw = globalThis.sessionStorage?.getItem(DISMISSED_KEY);
        const parsed = raw === undefined || raw === null ? null : JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.filter((key) => typeof key === 'string' && key !== '') : [];
      } catch {
        return [];
      }
    }

    function saveDismissedKeys(keys) {
      try {
        globalThis.sessionStorage?.setItem(DISMISSED_KEY, JSON.stringify(keys.slice(-DISMISSED_LIMIT)));
      } catch {
        /* storage unavailable: the in-memory dismissal still works */
      }
    }

    function hydrateDismissedKeys() {
      if (dismissedHydrated) return;
      dismissedHydrated = true;
      for (const key of loadDismissedKeys()) dismissedNoticeKeys.add(key);
    }

    /** Remember one notice as ignored for every mounted dock and every remount. */
    function rememberDismissedNotice(entry) {
      const key = noticeKey(entry);
      if (key === '') return false;
      hydrateDismissedKeys();
      if (dismissedNoticeKeys.has(key)) return false;
      dismissedNoticeKeys.add(key);
      // The old composite keys are aliases now; keeping them would only crowd
      // the 100-key cap and could hide a later review by coincidence.
      for (const legacy of legacyNoticeKeys(entry)) {
        if (legacy !== key) dismissedNoticeKeys.delete(legacy);
      }
      saveDismissedKeys([...dismissedNoticeKeys]);
      for (const watcher of dismissedWatchers) {
        try { watcher(new Set(dismissedNoticeKeys)); } catch { /* one dead dock must not stop the rest */ }
      }
      return true;
    }

    /** Test hook: the keys remembered by this client module right now. */
    function dismissedSnapshot() {
      hydrateDismissedKeys();
      return new Set(dismissedNoticeKeys);
    }

    function ReviewPanel({ sessionId = null } = {}) {
      const [view, setView] = React.useState({ pending: null, available: false, virtual_threshold: 500, waiting: [], queued: [] });
      // Re-render on a language switch: `T` reads the active locale at call time,
      // but something has to ask React to render again.
      useLocaleTick();
      const [draft, setDraft] = React.useState({});
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState('');
      // Host session expired (401): shown even when there is no review on screen.
      const [authIssue, setAuthIssue] = React.useState(unauthorizedNotice);
      React.useEffect(() => {
        unauthorizedWatchers.add(setAuthIssue);
        setAuthIssue(unauthorizedNotice);
        return () => { unauthorizedWatchers.delete(setAuthIssue); };
      }, []);
      const [collapsed, setCollapsed] = React.useState(false);
      // null = the CSS default height; a number = the user dragged the grip.
      const [panelHeight, setPanelHeight] = React.useState(null);
      const cardRef = React.useRef(null);
      const dragRef = React.useRef(null);
      // Which review the draft state/saves below belong to (kept per review id).
      const draftIdRef = React.useRef(null);
      const [dismissedNotices, setDismissedNotices] = React.useState(() => {
        hydrateDismissedKeys();
        return new Set(dismissedNoticeKeys);
      });
      // Keep every mounted dock in sync without relying on storage being
      // readable again: the module-level set is the source of truth.
      React.useEffect(() => {
        hydrateDismissedKeys();
        dismissedWatchers.add(setDismissedNotices);
        setDismissedNotices(new Set(dismissedNoticeKeys));
        return () => { dismissedWatchers.delete(setDismissedNotices); };
      }, []);

      const startResize = (event) => {
        const card = cardRef.current;
        if (card === null) return;
        event.preventDefault();
        const startH = card.getBoundingClientRect().height;
        dragRef.current = { startY: event.clientY, startH };
        if (typeof event.currentTarget.setPointerCapture === 'function') {
          event.currentTarget.setPointerCapture(event.pointerId);
        }
        setPanelHeight(clampPanelHeight(startH));
      };

      const moveResize = (event) => {
        const drag = dragRef.current;
        if (drag === null) return;
        // The grip sits on the top edge: dragging up (negative dy) makes the
        // panel taller, dragging down makes it shorter.
        setPanelHeight(clampPanelHeight(drag.startH - (event.clientY - drag.startY)));
      };

      const endResize = (event) => {
        if (dragRef.current === null) return;
        dragRef.current = null;
        if (typeof event.currentTarget.releasePointerCapture === 'function') {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      };

      // Every draft write goes through here so the per-review draft store stays
      // in sync with the component state. Other reviews' drafts are never touched.
      const commitDraft = (updater) => {
        setDraft((prev) => {
          const next = typeof updater === 'function' ? updater(prev) : updater;
          const reviewId = draftIdRef.current;
          if (reviewId !== null) saveDraftFor(reviewId, next);
          return next;
        });
      };

      const dismissNotice = (entry) => {
        rememberDismissedNotice(entry);
      };

      React.useEffect(() => {
        let alive = true;
        let timer = null;
        const poll = async () => {
          let pending = null;
          try {
            // The language rides the poll: the host has no locale service, and it
            // uses this value for the option labels, errors and report text. The
            // session id makes the host hide a review asked by another session.
            const query = 'state?locale=' + encodeURIComponent(currentLang())
              + (typeof sessionId === 'string' && sessionId !== '' ? '&session=' + encodeURIComponent(sessionId) : '');
            const body = await request(query);
            if (!alive) return;
            if (typeof body.token === 'string' && body.token !== '') submitToken = body.token;
            noteQueueLimit(body.max_queue);
            // Belt and braces: the host already hides other sessions' reviews,
            // but a stale response must not paint them into this one either.
            const reported = body.pending ?? null;
            const own = reported !== null && typeof reported.session_id === 'string'
              && reported.session_id !== ''
              && typeof sessionId === 'string' && sessionId !== ''
              && reported.session_id !== sessionId
              ? null
              : reported;
            setView({
              pending: own,
              available: body.available === true,
              virtual_threshold: Number.isInteger(body.virtual_threshold) ? body.virtual_threshold : 500,
              waiting: Array.isArray(body.waiting) ? body.waiting : [],
              queued: Array.isArray(body.queued) ? body.queued : [],
            });
            pending = own;
          } catch {
            if (alive) setView((prev) => ({ ...prev, pending: null, available: false, waiting: [], queued: [] }));
          }
          if (alive) timer = setTimeout(poll, pending === null ? POLL_IDLE_MS : POLL_WAIT_MS);
        };
        poll();
        return () => {
          alive = false;
          if (timer !== null) clearTimeout(timer);
        };
      }, []);

      const pending = view.pending;
      const pendingId = pending === null ? null : pending.id;
      draftIdRef.current = pendingId;

      // A remount or a switch to another session restores THAT review's own
      // draft; drafts of reviews shown in other sessions stay in the store.
      // pending === null until the first poll returns must not touch the store
      // (clearing it there is what used to make Settings wipe the draft).
      React.useEffect(() => {
        if (pendingId !== null) {
          setDraft(draftFor(pendingId));
        } else {
          setDraft({});
        }
        setError('');
        setBusy(false);
        setCollapsed(false);
        setPanelHeight(null);
      }, [pendingId === null ? '' : pendingId]);

      // Very large batches render every row but let the browser skip off-screen
      // layout/paint (see the .virtual CSS rule); rendering one DOM row per item
      // used to freeze the panel on a 100k-item review.
      const VIRTUAL_THRESHOLD = Number.isInteger(view.virtual_threshold) ? view.virtual_threshold : 500;

      // Group once per review, never per scroll frame.
      const model = React.useMemo(() => {
        const source = view.pending;
        const its = source && Array.isArray(source.items) ? source.items : [];
        const gs = [];
        its.forEach((item, index) => {
          const key = String(item.group ?? item.header ?? '').trim() || T('panel.ungrouped');
          const last = gs[gs.length - 1];
          if (last !== undefined && last.key === key) last.items.push({ item, index });
          else gs.push({ key, items: [{ item, index }] });
        });
        // The bulk row applies the group's fixed verdict set; it is recognised by
        // the tone the host tagged the options with, not by their (translated) text.
        const BULK_TONES = ['pass', 'fail', 'pending'];
        for (const group of gs) {
          // Which bulk verdicts make sense for this group: only the tones its
          // items actually offer. A choice/scale/text group has none, so its
          // header keeps just the clear button instead of three dead ones.
          const toneLabels = new Map();
          for (const entry of group.items) {
            for (const option of verdictsOf(entry.item)) {
              if (!toneLabels.has(option.tone)) toneLabels.set(option.tone, option.label);
            }
          }
          group.bulk = BULK_TONES
            .filter((tone) => toneLabels.has(tone))
            .map((tone) => ({ tone, label: toneLabels.get(tone) }));
        }
        return { groups: gs };
      }, [view.pending]);

      // A4 polish: own-queue notes and cross-session notices stack above the
      // dock in ONE chronological order, newest on top (read from the bottom up
      // the list runs oldest to newest). Cross-session notices can be dismissed
      // until that review goes away; a new review has its own created_at key.
      const waitingOthers = Array.isArray(view.waiting) ? view.waiting : [];
      const ownQueued = Array.isArray(view.queued) ? view.queued : [];
      const noticeNodes = [];
      for (const { kind, entry } of visibleNoticeEntries(ownQueued, waitingOthers, dismissedNotices)) {
        if (kind === 'own') {
          noticeNodes.push(h('div', {
            className: 'brx-queue-note',
            key: 'own-queue:' + String(entry.title ?? '') + ':' + String(entry.ahead ?? ''),
          }, T('queue.own', { title: entry.title || T('panel.title'), ahead: entry.ahead ?? 0 })));
          continue;
        }
        const name = sessionDisplayName(entry.session_id) || T('others.unknown');
        const vars = {
          session: name,
          title: entry.title || T('panel.title'),
          count: Number.isFinite(entry.count) ? entry.count : 0,
          ahead: Number.isFinite(entry.ahead) ? entry.ahead : 0,
        };
        const text = entry.queued === true ? T('others.queued', vars) : T('others.waiting', vars);
        noticeNodes.push(h('div', {
          className: 'brx-other',
          key: 'other:' + noticeKey(entry),
        },
          h('span', { className: 'brx-other-t' }, text),
          h('span', { className: 'brx-other-actions' },
            h('button', {
              type: 'button',
              className: 'brx-btn sm',
              title: T('others.jump'),
              onClick: () => { openSessionById(entry.session_id); },
            }, T('others.jump')),
            h('button', {
              type: 'button',
              className: 'brx-btn sm',
              title: T('others.dismiss'),
              'aria-label': T('others.dismiss'),
              onClick: () => { dismissNotice(entry); },
            }, T('others.dismiss')))));
      }
      const notices = noticeNodes.length > 0
        ? h('div', { className: 'brx-notices', role: 'status' }, noticeNodes)
        : null;
      const authBanner = authIssue === true
        ? h('div', { className: 'brx-auth', role: 'alert' }, T('panel.warn401'))
        : null;
      if (pending === null) {
        if (notices === null) return authBanner;
        return h(React.Fragment, null, notices, authBanner);
      }

      const items = Array.isArray(pending.items) ? pending.items : [];
      const filled = items.filter((item) => {
        const entry = draft[item.id] ?? {};
        const selected = Array.isArray(entry.selected) ? entry.selected : [];
        return selected.length > 0 || (entry.note ?? '').trim() !== '';
      }).length;
      const progress = progressUi(filled, items.length);
      const progressText = T('panel.stat', { filled: progress.filled, total: progress.total });

      const setVerdict = (item, label, multi) => {
        // "都不做"/"none" is mutually exclusive even inside a multi-select: ticking
        // it clears every other option, and ticking another clears it.
        const exclusiveLabels = new Set(
          verdictsOf(item).filter((option) => option.exclusive).map((option) => option.label),
        );
        commitDraft((prev) => {
          const current = Array.isArray(prev[item.id]?.selected) ? prev[item.id].selected : [];
          let next;
          if (!multi) {
            next = current.length === 1 && current[0] === label ? [] : [label];
          } else if (exclusiveLabels.has(label)) {
            next = current.includes(label) ? [] : [label];
          } else {
            const kept = current.filter((value) => !exclusiveLabels.has(value));
            next = kept.includes(label) ? kept.filter((value) => value !== label) : [...kept, label];
          }
          return { ...prev, [item.id]: { ...prev[item.id], selected: next } };
        });
      };
      const setNote = (id, note) => {
        commitDraft((prev) => ({ ...prev, [id]: { ...prev[id], note } }));
      };

      // The review belongs to the session that asked for it; naming the session
      // lets the host refuse a submit or cancel from another session even though
      // the token is shared by every page the host serves.
      const sessionKey = typeof sessionId === 'string' && sessionId !== '' ? sessionId : null;

      const submit = async () => {
        setBusy(true);
        setError('');
        try {
          const answers = items.map((item) => ({
            id: String(item.id),
            selected: Array.isArray(draft[item.id]?.selected) ? draft[item.id].selected : [],
            custom: typeof draft[item.id]?.note === 'string' ? draft[item.id].note : '',
          }));
          const body = await request('submit', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: pending.id, session: sessionKey, answers }),
          });
          if (body?.ok === true) {
            dropDraftFor(pending.id);
            setView((prev) => ({ ...prev, pending: null, available: true }));
          } else {
            setError(body?.error ?? T('panel.submitFail'));
          }
        } catch (err) {
          setError(err?.code === 'STALE_TOKEN' ? T('panel.stale') : String(err?.message ?? err));
        } finally {
          setBusy(false);
        }
      };

      const cancel = async () => {
        setBusy(true);
        setError('');
        try {
          await request('cancel', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: pending.id, session: sessionKey, reason: 'skipped' }),
          });
          dropDraftFor(pending.id);
          setView((prev) => ({ ...prev, pending: null, available: true }));
        } catch (err) {
          setError(err?.code === 'STALE_TOKEN' ? T('panel.stale') : String(err?.message ?? err));
        } finally {
          setBusy(false);
        }
      };

      const bulkGroup = (groupItems, label) => {
        commitDraft((prev) => {
          const next = { ...prev };
          for (const { item } of groupItems) {
            if (!verdictsOf(item).some((option) => option.label === label)) continue;
            next[item.id] = { ...next[item.id], selected: [label] };
          }
          return next;
        });
      };

      const clearGroup = (groupItems) => {
        commitDraft((prev) => {
          const next = { ...prev };
          for (const { item } of groupItems) delete next[item.id];
          return next;
        });
      };

      const rowNode = (item, index) => {
        const options = verdictsOf(item);
        const entry = draft[item.id] ?? {};
        const selected = Array.isArray(entry.selected) ? entry.selected : [];
        const numbered = isChoiceSet(options);
        // Options carrying a note stack label above note, like the native card;
        // a note-less group keeps the compact inline row of buttons.
        const stacked = options.some((option) => option.note !== '');
        // A caller may number the options itself: a letter ("B 双模型档（推荐）")
        // or a number ("1. 直连 18080"). Either marker means the caller owns the
        // numbering, so the panel does not prefix the position letter on top of
        // it — that produced "A. B …" and "A. 1. …". A bare number followed by a
        // space is left alone, because "5 分钟超时" is text, not a number.
        const callerMarked = (text) =>
          /^[A-Za-z](?:[\s.、．:：)）]|$)/.test(text) || /^\d+[.、．:：)）]\s*/.test(text);
        const prefix = (option, optionIndex) => {
          const text = verdictText(option.tone, option.label);
          return numbered && !callerMarked(text)
            ? String.fromCharCode(65 + optionIndex) + '. ' + text
            : text;
        };
        const actions = options.length === 0
          ? null
          : stacked
            ? h('div', { className: 'brx-opts' },
                options.map((option, optionIndex) => h('button', {
                  key: option.label,
                  type: 'button',
                  className: 'brx-opt ' + option.tone + (selected.includes(option.label) ? ' on' : ''),
                  disabled: busy,
                  onClick: () => setVerdict(item, option.label, item.multiSelect === true),
                },
                  h('span', { className: 'brx-opt-t' }, prefix(option, optionIndex)),
                  h('span', { className: 'brx-opt-d' }, option.note),
                )),
              )
            : h('div', { className: 'brx-acts' },
                options.map((option, optionIndex) => h('button', {
                  key: option.label,
                  type: 'button',
                  className: optionButtonClass(option.tone, selected.includes(option.label)),
                  disabled: busy,
                  onClick: () => setVerdict(item, option.label, item.multiSelect === true),
                }, prefix(option, optionIndex))),
              );
        return h('div', { key: item.id, className: 'brx-row' },
          h('div', { className: 'brx-row-t' },
            h('span', { className: 'brx-num' }, String(index + 1)),
            h('span', {}, item.question ?? String(item.id)),
            item.multiSelect ? h('span', { className: 'brx-multi' }, T('panel.multi')) : null,
          ),
          item.detail ? h('div', { className: 'brx-detail' }, item.detail) : null,
          h('div', { className: 'brx-line' },
            actions,
            h('textarea', {
              className: 'brx-note',
              placeholder: options.length > 0 ? T('panel.note') : T('panel.answer'),
              rows: options.length > 0 ? 1 : 2,
              value: entry.note ?? '',
              disabled: busy,
              onChange: (event) => setNote(item.id, event.target.value),
            }),
          ),
        );
      };

      // Group consecutive items by `group` (falling back to the card header). A
      // batch of 100 is workable when it arrives sorted into a handful of groups;
      // a flat list of 100 is not.
      const groups = model.groups;

      // Only the verdicts this group actually offers: a group of choice/scale/text
      // items has no 通过/不通过/待定 buttons at all, only 清空.
      const groupActions = (group) => h('div', { className: 'brx-group-acts' },
        (Array.isArray(group.bulk) ? group.bulk : []).map((bulk) => h('button', {
          key: bulk.tone,
          type: 'button',
          className: 'brx-btn sm',
          disabled: busy,
          onClick: () => bulkGroup(group.items, bulk.label),
        }, T('panel.bulk', { label: verdictText(bulk.tone, bulk.label) }))),
        h('button', { type: 'button', className: 'brx-btn sm', disabled: busy, onClick: () => clearGroup(group.items) }, T('panel.clear')),
      );

      const groupNodes = groups.map((group, groupIndex) => h('div', {
        key: group.key + ':' + groupIndex,
        className: 'brx-group',
      },
        h('div', { className: 'brx-group-hd' },
          h('span', {}, h('b', {}, group.key), T('panel.count', { n: group.items.length })),
          groupActions(group),
        ),
        group.items.map(({ item, index }) => rowNode(item, index)),
      ));

      // Very large batches skip off-screen layout/paint through content-visibility
      // instead of a hand-rolled fixed-height window: every row keeps its real
      // height, so a tall row (detail line, stacked option notes) can never be
      // clipped and its buttons stay clickable.
      const virtualMode = items.length > VIRTUAL_THRESHOLD;

      const ui = collapseUi(collapsed);

      const cardStyle = panelHeight === null || collapsed === true
        ? undefined
        : { height: panelHeight + 'px', maxHeight: 'none' };

      const card = h('div', { className: ui.cardClass, ref: cardRef, style: cardStyle },
        // Drag handle on the top edge: the card's height is otherwise fixed (62vh /
        // 560px), which hides rows of a 5+ item review behind an inconspicuous
        // scrollbar. Pointer-only by request — no keyboard path, no focus stop.
        h('div', {
          className: 'brx-grip',
          title: T('panel.resize'),
          onPointerDown: startResize,
          onPointerMove: moveResize,
          onPointerUp: endResize,
          onPointerCancel: endResize,
        }),
        h('div', { className: 'brx-hd' },
          h('div', { style: { minWidth: 0 } },
            h('h3', { className: 'brx-title' }, pending.title || T('panel.title')),
            h('p', { className: 'brx-sub' }, T('panel.subtitle', { n: items.length })),
          ),
          h('button', {
            type: 'button',
            className: 'brx-toggle',
            'aria-expanded': ui.expanded,
            title: ui.label,
            onClick: () => setCollapsed((value) => !value),
          },
            h('span', { className: 'brx-toggle-i', 'aria-hidden': 'true' }, ui.icon),
            ui.label),
        ),
        // A3: the bar spans the card width and sits in the same row as the one
        // count; the unfilled remainder stays visible as the grey track. The row
        // is outside .brx-hd so its length follows the panel, not the title text.
        h('div', { className: 'brx-progress-row' },
          h('span', { className: 'brx-stat' }, progressText),
          h('div', {
            className: 'brx-progress',
            role: 'progressbar',
            'aria-valuemin': 0,
            'aria-valuemax': progress.total,
            'aria-valuenow': progress.filled,
            'aria-valuetext': progressText,
          }, h('i', { style: { width: progress.percent + '%' } })),
        ),
        items.length >= 50
          ? h('div', { className: 'brx-hint' }, T('panel.slow', { n: items.length }))
          : null,
        h('div', { className: virtualMode ? 'brx-list virtual' : 'brx-list' }, groupNodes),
        error !== '' ? h('div', { className: 'brx-err' }, error) : null,
        authBanner,
        h('div', { className: 'brx-ft' },
          h('div', { style: { display: 'flex', gap: 8, marginLeft: 'auto' } },
            h('button', { type: 'button', className: 'brx-btn', disabled: busy, onClick: cancel }, T('panel.skip')),
            h('button', {
              type: 'button',
              className: 'brx-btn on',
              disabled: busy,
              onClick: submit,
            }, busy ? T('panel.submitting') : T('panel.submit')),
          ),
        ),
      );
      return notices === null ? card : h(React.Fragment, null, notices, card);
    }

    /** Settings page: frequent tunables stay visible, the rest hides behind Advanced. */
    const BASIC_FIELDS = [
      { key: 'maxQueue' },
      { key: 'panelThreshold' },
      { key: 'maxItems' },
      { key: 'panelTimeoutMs', unit: 'min' },
    ];
    const ADVANCED_FIELDS = [
      { key: 'waitSliceMs' },
      { key: 'virtualThreshold' },
      { key: 'maxBodyBytes' },
    ];

    const BUNDLE_NAME = 'dsh-batch-review';

    /**
     * DSH 0.4.0-rc.1+ native Plugins page: list entries in
     * `plugins.bundle.settings` render on the bundle's Settings tab. Show the
     * form only for this plugin's own bundle page; other bundles get null.
     */
    function BundleSettingsTab({ subject } = {}) {
      if (subject?.kind !== 'bundle' || subject?.pkg?.name !== BUNDLE_NAME) return null;
      return h('div', { className: 'brx-plugin-settings' },
        h('div', { className: 'brx-plugin-settings-hd' }, T('settings.title')),
        h(SettingsTab, null));
    }

    function SettingsTab() {
      useLocaleTick();
      const [state, setState] = React.useState({
        loading: true, error: '', config: {}, defaults: {}, limits: {}, path: '',
      });
      const [draft, setDraft] = React.useState({});
      const [baseline, setBaseline] = React.useState({});
      const [busy, setBusy] = React.useState(false);
      const [note, setNote] = React.useState('');
      const [advanced, setAdvanced] = React.useState(false);

      React.useEffect(() => {
        let alive = true;
        // `GET /config` needs the panel token and `/state` is the only route
        // that hands it out. `probe=token` reads it without claiming the panel is
        // mounted: opening Settings must not make a review wait for a panel that
        // is not on screen.
        (async () => {
          try {
            await request('state?probe=token');
          } catch {
            /* the config request below reports the real failure */
          }
          return request('config');
        })()
          .then((body) => {
            if (!alive) return;
            setState({
              loading: false,
              error: '',
              config: body.config ?? {},
              defaults: body.defaults ?? {},
              limits: body.limits ?? {},
              path: body.path ?? '',
            });
            setDraft(body.config ?? {});
            setBaseline(body.config ?? {});
          })
          .catch((error) => {
            if (!alive) return;
            setState((prev) => ({ ...prev, loading: false, error: String(error?.message ?? error) }));
          });
        return () => { alive = false; };
      }, []);

      const save = () => {
        // Only the keys this page changed go out; see buildPatch for why.
        const patch = buildPatch(draft, baseline);
        if (Object.keys(patch).length === 0) {
          setNote(T('settings.noChange'));
          return;
        }
        setBusy(true);
        setNote('');
        request('config', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(patch),
        })
          .then((body) => {
            const next = body.config ?? draft;
            setState((prev) => ({ ...prev, config: next }));
            setDraft(next);
            setBaseline(next);
            setNote(T('settings.saved'));
          })
          .catch((error) => setNote(T('settings.saveFail', { message: String(error?.message ?? error) })))
          .finally(() => setBusy(false));
      };

      if (state.loading) return h('div', { className: 'brx-set' }, T('settings.loading'));
      if (state.error !== '') {
        return h('div', { className: 'brx-set' }, h('div', { className: 'brx-err' }, state.error));
      }

      const fieldRow = (field) => {
        const limit = state.limits?.[field.key] ?? {};
        // The timeout is stored in milliseconds (cordis compatibility) but the
        // settings tab talks minutes: 0 means no limit. Everything else is a
        // straight number field.
        const isMin = field.unit === 'min';
        const min = isMin ? Math.floor((limit.min ?? 0) / 60000) : limit.min;
        const max = isMin ? Math.floor((limit.max ?? 0) / 60000) : limit.max;
        const stored = draft[field.key];
        const shown = isMin && stored !== null && stored !== undefined
          ? Math.round(Number(stored) / 60000)
          : (stored ?? '');
        const range = limit.min === undefined ? '' : T('settings.range', { min, max });
        return h('label', { key: field.key, className: 'brx-set-row' },
          h('span', { className: 'brx-set-k' }, T('field.' + field.key + '.label')),
          h('input', {
            type: 'number',
            className: 'brx-set-in',
            min,
            max,
            value: shown,
            disabled: busy,
            onChange: (event) => setDraft((prev) => ({
              ...prev,
              [field.key]: event.target.value === ''
                ? null
                : (isMin ? Math.round(Number(event.target.value) * 60000) : Number(event.target.value)),
            })),
          }),
          h('span', { className: 'brx-set-d' }, T('field.' + field.key + '.hint') + range),
        );
      };

      return h('div', { className: 'brx-set' },
        h('p', { className: 'brx-set-hd' },
          T('settings.intro', { path: state.path || T('settings.file') })),
        BASIC_FIELDS.map(fieldRow),
        h('button', {
          type: 'button',
          className: 'brx-set-toggle',
          disabled: busy,
          onClick: () => setAdvanced((prev) => !prev),
        }, advanced ? T('settings.collapse') : T('settings.advanced')),
        advanced
          ? h('div', { className: 'brx-set-adv' },
              h('p', { className: 'brx-set-hd' }, T('settings.advancedIntro')),
              ADVANCED_FIELDS.map(fieldRow),
              h('label', { className: 'brx-set-row' },
                h('span', { className: 'brx-set-k' }, T('field.allowExternalPersist.label')),
                h('input', {
                  type: 'checkbox',
                  checked: draft.allowExternalPersist === true,
                  disabled: busy,
                  onChange: (event) => setDraft((prev) => ({ ...prev, allowExternalPersist: event.target.checked })),
                }),
                h('span', { className: 'brx-set-d' }, T('field.allowExternalPersist.hint')),
              ),
              h('label', { className: 'brx-set-row' },
                h('span', { className: 'brx-set-k' }, T('field.injectRoutingRule.label')),
                h('input', {
                  type: 'checkbox',
                  checked: draft.injectRoutingRule !== false,
                  disabled: busy,
                  onChange: (event) => setDraft((prev) => ({ ...prev, injectRoutingRule: event.target.checked })),
                }),
                h('span', { className: 'brx-set-d' }, T('field.injectRoutingRule.hint')),
              ),
            )
          : null,
        h('div', { className: 'brx-set-ft' },
          note !== '' ? h('span', { className: 'brx-set-note' }, note) : h('span'),
          h('button', {
            type: 'button',
            className: 'brx-btn',
            disabled: busy,
            title: T('settings.resetTitle'),
            onClick: () => {
              setDraft({ ...(state.defaults ?? {}) });
              setNote(T('settings.resetNote'));
            },
          }, T('settings.reset')),
          h('button', {
            type: 'button',
            className: 'brx-btn on',
            disabled: busy,
            onClick: save,
          }, busy ? T('settings.saving') : T('settings.save')),
        ),
      );
    }

    return {
      inject: ['slots'],
      // Pure helpers, exposed for the unit tests: the settings page's patch builder
      // is the one piece of client logic a wrong edit silently breaks, and
      // `activeLang` is the only non-render entry into the late-service retry.
      __test: { activeLang, verdictText, optionButtonClass, buildPatch, collapseUi, clampPanelHeight, progressUi, openSessionById, sessionDisplayName, noticeKey, legacyNoticeKeys, orderedNoticeEntries, visibleNoticeEntries, loadDismissedKeys, saveDismissedKeys, rememberDismissedNotice, dismissedSnapshot, draftFor, saveDraftFor, dropDraftFor, draftLimitForQueue, noteQueueLimit },
      apply(ctx) {
        ctx.effect(() => installStyles());
        hostCtx = ctx;
        // The locale service is optional: `inject` covers hard dependencies only,
        // and touching `ctx.locale` without declaring it throws ("cannot get
        // property locale without inject"). Read it through ctx.get() instead, so
        // a composition without the service keeps the Chinese copy.
        // Register the dictionaries once the (optional) locale service exists. The
        // per-locale form is the one the client runner types declare
        // (`register(ns, locale, dict): () => void`); both shipped locales are
        // registered so a switch has them ready. The registration is retried from
        // resolveLocaleService when the service appears after this plugin applies.
        ctx.effect(() => {
          let dispose = null;
          // `resolveLocaleService` may call back into `register` while the first
          // call is still inside it (the service is already present, so resolving
          // it runs `pendingRegister`); without this guard the dictionaries are
          // registered twice and the first pair of disposers is lost.
          let registering = false;
          const register = () => {
            if (dispose !== null || registering) return;
            registering = true;
            try {
              const svc = resolveLocaleService();
              if (svc === null || typeof svc.register !== 'function') return;
              const offZh = svc.register(NS, 'zh', ZH);
              const offEn = svc.register(NS, 'en', EN);
              dispose = () => {
                try {
                  offZh?.();
                } catch {
                  /* already unregistered */
                }
                try {
                  offEn?.();
                } catch {
                  /* already unregistered */
                }
              };
            } finally {
              registering = false;
            }
          };
          pendingRegister = register;
          try {
            register();
          } catch (error) {
            try {
              console.warn('[dsh-batch-review] locale dictionaries not registered:', error);
            } catch {
              /* nothing left to do */
            }
          }
          return () => {
            pendingRegister = null;
            if (dispose !== null) {
              const unregister = dispose;
              dispose = null;
              unregister();
            }
          };
        }, 'dsh-batch-review: dictionaries');
        try {
          ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
            name: 'conversation.input.dock',
            id: PANEL_ID,
            order: 10,
            // The dock slot is session-scoped. The id lets the panel show only
            // the review that belongs to the session it is rendered in.
            inject: (sessionId) => ({ sessionId: typeof sessionId === 'string' ? sessionId : null }),
          }, ReviewPanel));
        } catch (error) {
          try {
            console.warn('[dsh-batch-review] panel slot not registered:', error);
          } catch {
            /* nothing left to do */
          }
        }
        // Settings → left nav gets its own ［批阅面板］ section. `settings.section`
        // is what third-party plugins use (dsh-at-file, the skins, …); the
        // `settings.plugins.tab` list only grows a tab bar once a second entry
        // exists, so it is the wrong surface for a single settings page.
        try {
          ctx.slots.inject('settings.section', () => ctx.slots.register({
            name: 'settings.section',
            id: 'batch-review',
            order: 60,
            label: () => T('settings.title'),
          }, SettingsTab));
        } catch (error) {
          try {
            console.warn('[dsh-batch-review] settings section not registered:', error);
          } catch {
            /* nothing left to do */
          }
        }
        // DSH 0.4.0-rc.1+ native Plugins page: its bundle Settings tab renders
        // `plugins.bundle.settings` list entries after the bundle's own form and
        // before its component rows. On older hosts the slot is never declared,
        // so this inject waits harmlessly while settings.section above keeps the
        // Settings → 批阅面板 entry working.
        try {
          ctx.slots.inject('plugins.bundle.settings', () => ctx.slots.register({
            name: 'plugins.bundle.settings',
            id: 'batch-review-settings',
            order: 60,
          }, BundleSettingsTab));
        } catch (error) {
          try {
            console.warn('[dsh-batch-review] plugin-page settings not registered:', error);
          } catch {
            /* nothing left to do */
          }
        }
      },
    };
  },
});
