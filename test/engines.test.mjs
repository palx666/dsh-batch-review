import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// Minimal SemVer 2.0 comparison, used only to check the range this package
// ships in package.json. It follows node-semver's prerelease rule: a
// prerelease version only satisfies a comparator set when some comparator in
// that set names the same major.minor.patch with a prerelease of its own. That
// is exactly why the old range ">=0.2.1-rc.3 <=0.2.2" rejected 0.2.2-rc.1 even
// though the README said it had been checked on 0.2.2-rc.1.

function parseVersion(text) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/.exec(
    String(text).trim(),
  );
  if (match === null) throw new Error('invalid version: ' + text);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    pre: match[4] === undefined || match[4] === '' ? [] : match[4].split('.'),
  };
}

function compareIdentifiers(left, right) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) return Number(left) - Number(right);
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (a.major !== b.major) return a.major < b.major ? -1 : 1;
  if (a.minor !== b.minor) return a.minor < b.minor ? -1 : 1;
  if (a.patch !== b.patch) return a.patch < b.patch ? -1 : 1;
  if (a.pre.length === 0 && b.pre.length === 0) return 0;
  if (a.pre.length === 0) return 1;
  if (b.pre.length === 0) return -1;
  const length = Math.max(a.pre.length, b.pre.length);
  for (let index = 0; index < length; index += 1) {
    if (a.pre[index] === undefined) return -1;
    if (b.pre[index] === undefined) return 1;
    const order = compareIdentifiers(a.pre[index], b.pre[index]);
    if (order !== 0) return order;
  }
  return 0;
}

function splitComparators(text) {
  return text
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((raw) => {
      const match = /^(>=|<=|>|<|=)?(.+)$/.exec(raw);
      if (match === null) throw new Error('invalid comparator: ' + raw);
      return { op: match[1] ?? '=', version: match[2] };
    });
}

function testComparator(version, comparator) {
  const order = compareVersions(version, comparator.version);
  switch (comparator.op) {
    case '>=':
      return order >= 0;
    case '>':
      return order > 0;
    case '<=':
      return order <= 0;
    case '<':
      return order < 0;
    default:
      return order === 0;
  }
}

// The DSH plugin compatibility gate calls semver.satisfies(runtime, range, {
// includePrerelease: true}), so the manifest test below uses the same option;
// the default remains available for the plain node-semver regression lock.
function satisfies(versionText, rangeText, { includePrerelease = false } = {}) {
  const version = parseVersion(versionText);
  return rangeText.split('||').some((part) => {
    const comparators = splitComparators(part);
    if (!comparators.every((comparator) => testComparator(versionText, comparator))) {
      return false;
    }
    if (version.pre.length === 0 || includePrerelease) return true;
    return comparators.some((comparator) => {
      const bound = parseVersion(comparator.version);
      return bound.major === version.major &&
        bound.minor === version.minor &&
        bound.patch === version.patch &&
        bound.pre.length > 0;
    });
  });
}

const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));

test('engines.dsh accepts every host version the README claims to support', () => {
  const range = pkg.engines.dsh;
  const gate = { includePrerelease: true };
  const accepted = [
    '0.2.1-rc.3',
    '0.2.1-rc.5',
    '0.2.1',
    '0.2.2-rc.1',
    '0.2.2-rc.5',
    '0.2.2',
    '0.2.3-alpha.1',
    '0.2.3-alpha.4',
    '0.2.3-rc.1',
    '0.2.3',
    '0.3.0-alpha.1',
    '0.3.0-rc.1',
    '0.3.0',
    '0.4.0-alpha.1',
    '0.4.0-alpha.2',
    '0.4.0-alpha.3',
    '0.4.0-rc.1',
    '0.4.0',
    '0.4.1',
    '0.4.1-alpha.1',
    '0.4.9',
  ];
  for (const version of accepted) {
    assert.equal(satisfies(version, range, gate), true, version + ' must satisfy ' + range);
  }

  // 0.3.0 was checked against the 0.3.0-rc.1 packages: the dock slot, the slots
  // register/inject API, settings.section, userQuestions, connection, the
  // dsh.client manifest and window.__ModuleLoader__.load all still exist. A
  // later host needs a fresh decision (and a fresh line of this test).
  // 0.2.3-alpha.1–3 are inside the range but were never load-tested (only alpha.4
  // was); the range is kept for the 0.2.3 prerelease line on purpose.
  //
  // 0.4.0-alpha.2 was load-tested on the isolated @deepseek-ai/dsh@0.4.0-alpha.2
  // runtime: dsh plugin add accepted the manifest, the web profile composed and
  // loaded dsh-batch-review, /api/batch-review/health and /state answered 200
  // behind the host login fence, and the client bundle was served from the
  // WebBoot graph. Only alpha.2 was tested on this line; the range deliberately
  // covers the rest of 0.4.x (stable patches included) without claiming each was
  // individually exercised. On the real host, 0.4.0-rc.1 showed the plugin
  // active, the native plugin-page settings entry visible and a batch_review
  // verdict round trip passing. The range starts at 0.4.0-alpha.1 (maintainer
  // decision); alpha.1 itself was not individually load-tested. The upper bound
  // is <0.5.0-0 (not <0.5.0) because includePrerelease:true would otherwise let
  // 0.5.0-alpha.1 into the range too.
  const rejected = [
    '0.2.0', '0.2.1-rc.2', '0.3.1', '0.4.0-0', '0.4.0-alpha.0', '0.5.0-0',
    '0.5.0-alpha.1', '0.5.0-beta.1', '0.5.0', '0.2.4',
  ];
  for (const version of rejected) {
    assert.equal(satisfies(version, range, gate), false, version + ' must not satisfy ' + range);
  }
});

test('the old range really did exclude 0.2.2-rc.1', () => {
  // Regression lock: this is what the reviewer measured with npm SemVer 10.9.7,
  // and it explains why 0.2.2-rc.1 must be named by its own prerelease branch.
  assert.equal(satisfies('0.2.2-rc.1', '>=0.2.1-rc.3 <=0.2.2'), false);
  assert.equal(satisfies('0.2.1-rc.3', '>=0.2.1-rc.3 <=0.2.2'), true);
});
