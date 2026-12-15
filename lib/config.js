/**
 * User-editable tunables for `batch_review`.
 *
 * Precedence (lowest to highest):
 *
 *   1. the built-in defaults below;
 *   2. the cordis `config` block, i.e. whatever the profile's `cordis.patch.yml`
 *      pins for this plugin;
 *   3. the JSON file written by the Settings → left-nav ［批阅面板］ section.
 *
 * The file exists because the cordis block can only be edited by hand, followed
 * by a restart. It lives in the DSH home (`DSH_HOME` when the host exports it,
 * otherwise `~/.dsh`) so a plugin update does not wipe it.
 */

import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

import { DEFAULT_LANG, tr } from './i18n.js';

/** Defaults are part of the public contract: the settings tab shows them. */
export const DEFAULTS = Object.freeze({
  // 1 = every review uses the dock panel, even a single item. The native card
  // is the fallback for a panel that is not mounted, not the default surface.
  panelThreshold: 1,
  maxItems: 100,
  virtualThreshold: 500,
  // Same-session FIFO queue: how many reviews may wait behind the one on the
  // panel. Over the limit is a direct refusal, never a native-card fallback.
  maxQueue: 10,
  // How long a review may stay on the panel before it is declared unanswered.
  // The wait is sliced (one call waits one `waitSliceMs` slice, then the caller
  // resumes with the same review id), so this is the total budget, not a single
  // call's deadline. 15 minutes covers a real review; a longer cap only keeps a
  // forgotten panel blocked for longer.
  panelTimeoutMs: 15 * 60 * 1000,
  // One call's wait slice. The host's `run_code` budget cannot be read from a
  // plugin (`ToolRunContext` carries no deadline), so this stays a configured
  // value: 110 s is the stock 120 s budget minus 10 s to finish. Raise it only
  // after raising the host's ptc-runtime timeoutMs/maxTimeoutMs; a slice above
  // the program budget is never reached because the program is aborted first.
  waitSliceMs: 110 * 1000,
  maxBodyBytes: 64 * 1024 * 1024,
  allowExternalPersist: false,
  // Register the routing rule as a system-prompt section. On by default; a user
  // who would rather own the rule in AGENTS.md can switch it off.
  injectRoutingRule: true,
});

/** Hard bounds, also shown by the settings tab. Out-of-range values are errors. */
export const LIMITS = Object.freeze({
  panelThreshold: { min: 1, max: 100 },
  // 500 items is already 1-2 hours of human review; a higher ceiling has no use.
  maxItems: { min: 1, max: 500 },
  maxQueue: { min: 0, max: 100 },
  // Past ~2000 rows the DOM cost is the reason to virtualise, not a knob to raise.
  // Below 50 the virtual path is a test rig, not a setting: a batch that small fits
  // one screen.
  virtualThreshold: { min: 50, max: 2000 },
  // 0 (the new floor) means "no limit": the review never times out on its own
  // and the caller may resume it indefinitely. The settings tab edits this value
  // in minutes; it is stored in milliseconds for compatibility with cordis.patch.yml.
  panelTimeoutMs: { min: 0, max: 24 * 60 * 60 * 1000 },
  // 1 s keeps a resume loop from spinning; 15 min is the largest host budget we
  // know of, so a slice above it could never complete anyway.
  waitSliceMs: { min: 1000, max: 15 * 60 * 1000 },
  // A 100k-item review measured 19.46 MB; 128 MB keeps a 6x margin.
  maxBodyBytes: { min: 1024, max: 128 * 1024 * 1024 },
});

const NUMERIC = ['panelThreshold', 'maxItems', 'virtualThreshold', 'maxQueue', 'panelTimeoutMs', 'waitSliceMs', 'maxBodyBytes'];

/**
 * Keys that used to be tunables and are now gone. They are never applied; the
 * caller reads `deprecated` and logs a warning, so a leftover key in the
 * profile or the settings file does not look like it still does something.
 * `allowNonLoopback` is gone because the panel only serves loopback peers.
 */
const REMOVED_KEYS = ['allowNonLoopback'];

/** Removed keys present in `raw` (even as null, which used to mean "delete"). */
export function removedConfigKeys(raw) {
  const src = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return REMOVED_KEYS.filter((key) => Object.prototype.hasOwnProperty.call(src, key));
}

/** Absolute path of the user's settings file. */
export function configPath(env = process.env) {
  const configured = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : '';
  const home = configured !== '' ? configured : join(homedir(), '.dsh');
  return join(home, 'dsh-batch-review.config.json');
}

function readNumber(key, value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  const rounded = Math.floor(n);
  const { min, max } = LIMITS[key];
  if (rounded < min || rounded > max) return undefined;
  return rounded;
}

/**
 * Validate a partial config. Unknown keys are ignored; bad values are reported
 * rather than silently clamped, so the settings tab can say what is wrong. A
 * key that has been removed (`deprecated`) is dropped, never applied.
 *
 * `lang` only affects the message text: the settings page reports the UI
 * language on every request and `panel.saveConfig` passes it through.
 */
export function normalize(raw, lang = DEFAULT_LANG) {
  const src = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const values = {};
  const errors = [];
  const removals = [];
  const deprecated = removedConfigKeys(src);
  for (const key of NUMERIC) {
    // An explicit null is a request to drop the stored override and fall back to
    // the cordis/default layer; an absent key or '' is simply "no change".
    if (src[key] === null) {
      removals.push(key);
      continue;
    }
    if (src[key] === undefined || src[key] === '') continue;
    const value = readNumber(key, src[key]);
    if (value === undefined) {
      const { min, max } = LIMITS[key];
      errors.push(tr(lang, 'err.configInt', { key, min, max }));
    } else {
      values[key] = value;
    }
  }
  if (src.allowExternalPersist === null) {
    removals.push('allowExternalPersist');
  } else if (src.allowExternalPersist !== undefined) {
    if (typeof src.allowExternalPersist === 'boolean') values.allowExternalPersist = src.allowExternalPersist;
    else errors.push(tr(lang, 'err.configBool'));
  }
  if (src.injectRoutingRule === null) {
    removals.push('injectRoutingRule');
  } else if (src.injectRoutingRule !== undefined) {
    if (typeof src.injectRoutingRule === 'boolean') values.injectRoutingRule = src.injectRoutingRule;
    else errors.push(tr(lang, 'err.configBool'));
  }
  return { values, errors, removals, deprecated };
}

/** The settings file's raw object; a missing, corrupt or non-object file is {}. */
export function readFileConfigRaw(filePath = configPath()) {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/** Read the settings file; a missing or corrupt file is simply empty. */
export function readFileConfig(filePath = configPath()) {
  return normalize(readFileConfigRaw(filePath)).values;
}

/**
 * Merge `values` into the settings file, writing atomically.
 *
 * A `null` value deletes that key, which is how the Settings tab hands a tunable
 * back to the cordis/default layer. The temp file is unique per write so two
 * hosts sharing one DSH_HOME cannot truncate each other's half-written copy, and
 * the parent directory is created so a fresh DSH_HOME does not fail the first
 * save with ENOENT.
 */
export function writeFileConfig(values, filePath = configPath()) {
  const next = readFileConfig(filePath);
  for (const key of Object.keys(values ?? {})) {
    const value = values[key];
    if (value === null || value === undefined) delete next[key];
    else next[key] = value;
  }
  mkdirSync(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(next, null, 2) + '\n', 'utf8');
    renameSync(temp, filePath);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      /* best effort: the rename may already have consumed the temp file */
    }
    throw error;
  }
  return next;
}

/** Defaults < cordis config < settings file. */
export function resolveConfig(cordisConfig, filePath = configPath()) {
  return {
    ...DEFAULTS,
    ...normalize(cordisConfig).values,
    ...readFileConfig(filePath),
  };
}
