import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, rmdir, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { persistResult } from '../lib/tool.js';

// persist is a model-supplied path: these tests pin the containment rules so a
// junction/symlink placed inside an allowed root cannot redirect the write.

const payload = { summary: { total: 1, filled: 1 }, items: [{ id: '1', verdict: '通过' }] };

// A directory junction needs no privilege on Windows; elsewhere a plain dir
// symlink is the equivalent. Both report isSymbolicLink() === true to lstat.
const DIR_LINK = process.platform === 'win32' ? 'junction' : 'dir';

/** Remove a link/junction without ever touching what it points at. */
async function removeLink(link) {
  try {
    await rmdir(link);
  } catch {
    await rm(link, { force: true });
  }
}

test('a junction inside the allowed root cannot redirect the write outside it', async () => {
  const base = await mkdtemp(path.join(process.cwd(), '.tmp-persist-junction-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'dsh-batch-review-outside-'));
  const link = path.join(base, 'link');
  await symlink(outside, link, DIR_LINK);
  try {
    await assert.rejects(
      () => persistResult('link/escaped.json', payload, { baseDir: base }),
      (error) => error.code === 'PERSIST_OUTSIDE_CWD' && /越界/.test(error.message),
      'the real path is outside both allowed roots, so the write is refused',
    );
    await assert.rejects(
      () => readFile(path.join(outside, 'escaped.json'), 'utf8'),
      'nothing may land outside the allowed root',
    );
  } finally {
    await removeLink(link);
    await rm(base, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('a plain relative path inside the allowed root is written', async () => {
  const base = await mkdtemp(path.join(process.cwd(), '.tmp-persist-plain-'));
  const target = path.join(base, 'nested', 'result.json');
  try {
    const written = await persistResult('nested/result.json', payload, { baseDir: base });
    assert.equal(written, target);
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), payload);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('a path that climbs out with .. is refused', async () => {
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-batch-review-dotdot-'));
  const escaped = path.join(path.dirname(base), 'escaped-' + process.pid + '.json');
  try {
    await assert.rejects(
      () => persistResult(path.join('..', path.basename(escaped)), payload, { baseDir: base }),
      (error) => error.code === 'PERSIST_OUTSIDE_CWD',
      '.. must be normalised before the containment check',
    );
    await assert.rejects(() => readFile(escaped, 'utf8'), 'nothing may be written outside');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('a directory symlink standing at the persist target is refused', async () => {
  const base = await mkdtemp(path.join(process.cwd(), '.tmp-persist-dirlink-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'dsh-batch-review-dirlink-target-'));
  const link = path.join(base, 'dir-link');
  await symlink(outside, link, DIR_LINK);
  try {
    await assert.rejects(
      () => persistResult('dir-link', payload, { baseDir: base }),
      (error) => error.code === 'PERSIST_OUTSIDE_CWD' || error.code === 'PERSIST_SYMLINK',
      'a symlink that points at an outside directory is not a writable target',
    );
    await assert.rejects(
      () => readFile(path.join(outside, 'result.json'), 'utf8'),
      'the link target directory stays untouched',
    );
  } finally {
    await removeLink(link);
    await rm(base, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('a symlink target inside the allowed root is still refused, never followed', async () => {
  const base = await mkdtemp(path.join(process.cwd(), '.tmp-persist-insidelink-'));
  const real = path.join(base, 'real');
  await mkdir(real);
  const link = path.join(base, 'inside-link');
  await symlink(real, link, DIR_LINK);
  try {
    await assert.rejects(
      () => persistResult('inside-link', payload, { baseDir: base }),
      (error) => error.code === 'PERSIST_SYMLINK',
      'the containment check passes (the link stays inside), so the lstat guard must refuse it',
    );
    await assert.rejects(
      () => readFile(path.join(real, 'result.json'), 'utf8'),
      'lstat refusal means no write through the link',
    );
  } finally {
    await removeLink(link);
    await rm(base, { recursive: true, force: true });
  }
});

test('allowExternalPersist: true writes outside the allowed roots', async () => {
  const base = await mkdtemp(path.join(process.cwd(), '.tmp-persist-ext-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'dsh-batch-review-allow-ext-'));
  const target = path.join(outside, 'review.json');
  try {
    const written = await persistResult(target, payload, { baseDir: base, allowExternal: true });
    assert.equal(written, target);
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), payload);
  } finally {
    await rm(base, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});

test('allowExternalPersist: true still refuses a symlink at the target', async () => {
  const base = await mkdtemp(path.join(process.cwd(), '.tmp-persist-ext-link-'));
  const outside = await mkdtemp(path.join(tmpdir(), 'dsh-batch-review-ext-link-target-'));
  const link = path.join(base, 'link');
  await symlink(outside, link, DIR_LINK);
  try {
    await assert.rejects(
      () => persistResult('link', payload, { baseDir: base, allowExternal: true }),
      (error) => error.code === 'PERSIST_SYMLINK',
      'the owner opted out of containment, not of the no-symlink-target guard',
    );
    await assert.rejects(
      () => readFile(path.join(outside, 'result.json'), 'utf8'),
      'nothing may be written through the link',
    );
  } finally {
    await removeLink(link);
    await rm(base, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
