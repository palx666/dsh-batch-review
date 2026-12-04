import test from 'node:test';
import assert from 'node:assert/strict';
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  rmdir,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { persistResult, verifyPersistedFile } from '../lib/tool.js';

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

test('a hard link at the persist target is replaced, not written through', async () => {
  // Both directories sit under tmpdir (one volume, so fs.link works), but the
  // host file's directory is outside the allowed roots: before the fix the
  // in-place truncation followed the link and overwrote a file outside them.
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-batch-review-hardlink-base-'));
  const hostDir = await mkdtemp(path.join(tmpdir(), 'dsh-batch-review-hardlink-host-'));
  const host = path.join(hostDir, 'host.txt');
  const target = path.join(base, 'result.json');
  const original = 'the other end of the hard link must keep these bytes\n';
  try {
    await writeFile(host, original, 'utf8');
    await link(host, target);
    assert.equal((await stat(host)).ino, (await stat(target)).ino, 'the two names share one file');

    const written = await persistResult('result.json', payload, { baseDir: base });

    assert.equal(written, target);
    assert.equal(
      await readFile(host, 'utf8'),
      original,
      'unlink drops only the directory entry target named, so the other end is untouched',
    );
    assert.deepEqual(JSON.parse(await readFile(target, 'utf8')), payload);
    assert.equal((await stat(target)).nlink, 1, 'the target is a fresh file, not the shared inode');
    assert.equal((await stat(host)).nlink, 1);
    assert.deepEqual((await readdir(base)).sort(), ['result.json']);
  } finally {
    await rm(base, { recursive: true, force: true });
    await rm(hostDir, { recursive: true, force: true });
  }
});

test('a directory at the persist target is refused without leaving a temp file', async () => {
  const base = await mkdtemp(path.join(process.cwd(), '.tmp-persist-dirtarget-'));
  try {
    await mkdir(path.join(base, 'occupied'));
    await assert.rejects(
      () => persistResult('occupied', payload, { baseDir: base }),
      (error) => error.code === 'PERSIST_TARGET_NOT_FILE',
      'a directory is not a replaceable regular file',
    );
    assert.deepEqual(await readdir(base), ['occupied'], 'the failed write cleans its temp file up');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('a legal name starting with ".." stays inside the allowed root', async () => {
  // The allowed root is outside the process cwd on purpose: when the root is
  // inside the cwd, the cwd root would accept the path even with the old
  // startsWith('..') bug and hide the regression.
  const base = await mkdtemp(path.join(tmpdir(), 'dsh-batch-review-dotdot-name-'));
  try {
    const nested = await persistResult(path.join('..notes', 'out.json'), payload, { baseDir: base });
    assert.equal(nested, path.join(base, '..notes', 'out.json'));
    assert.deepEqual(JSON.parse(await readFile(nested, 'utf8')), payload);

    const flat = await persistResult('..result.json', payload, { baseDir: base });
    assert.equal(flat, path.join(base, '..result.json'));
    assert.deepEqual(JSON.parse(await readFile(flat, 'utf8')), payload);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('the post-write check refuses an empty file or a non-file target', async () => {
  const base = await mkdtemp(path.join(process.cwd(), '.tmp-persist-verify-'));
  const empty = path.join(base, 'empty.json');
  const directory = path.join(base, 'a-directory');
  try {
    await writeFile(empty, '', 'utf8');
    await mkdir(directory);
    await assert.rejects(
      () => verifyPersistedFile(empty),
      (error) => error.code === 'PERSIST_VERIFY_FAILED',
      'an empty target is not a successful persist',
    );
    await assert.rejects(
      () => verifyPersistedFile(directory),
      (error) => error.code === 'PERSIST_VERIFY_FAILED',
      'a directory is not a file',
    );
    const ok = path.join(base, 'ok.json');
    await writeFile(ok, '{}\n', 'utf8');
    assert.equal((await verifyPersistedFile(ok)).isFile(), true);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

const isWindows = process.platform === 'win32';

if (isWindows) {
  // A local admin share is only reachable with an elevated token. Where it is
  // not, the mapping cannot be observed end to end, so skip with the reason
  // instead of failing.
  test('a local admin-share UNC path is mapped to drive form and accepted', async (t) => {
    const base = await mkdtemp(path.join(tmpdir(), 'dsh-batch-review-unc-'));
    const root = path.parse(base).root;
    const letter = root.slice(0, 1);
    if (!/^[A-Za-z]$/.test(letter)) {
      await rm(base, { recursive: true, force: true });
      t.skip('the temp directory is not on a drive-letter path: ' + base);
      return;
    }
    const tail = base.slice(root.length);
    const localhostBase = '\\\\localhost\\' + letter + '$\\' + tail;
    const loopbackBase = '\\\\127.0.0.1\\' + letter + '$\\' + tail;
    try {
      for (const candidate of [localhostBase, loopbackBase]) {
        try {
          await realpath(candidate);
        } catch (error) {
          t.skip('the local admin share is not reachable: ' + (error.code || error.message));
          return;
        }
      }
      for (const [uncBase, name] of [
        [localhostBase, 'from-localhost.json'],
        [loopbackBase, 'from-loopback.json'],
      ]) {
        const written = await persistResult(path.join(uncBase, name), payload, { baseDir: base });
        assert.equal(written, path.join(base, name), name + ' is written in drive form');
        assert.deepEqual(JSON.parse(await readFile(written, 'utf8')), payload);
      }
      const relative = await persistResult('from-relative.json', payload, { baseDir: localhostBase });
      assert.equal(relative, path.join(base, 'from-relative.json'), 'a UNC baseDir normalises too');
      const extended = await persistResult(
        '\\\\?\\' + path.join(base, 'from-extended.json'),
        payload,
        { baseDir: base },
      );
      assert.equal(extended, path.join(base, 'from-extended.json'), 'a \\\\?\\ drive path folds too');
      assert.deepEqual(JSON.parse(await readFile(extended, 'utf8')), payload);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test('an NTFS alternate data stream path is refused', async () => {
    const base = await mkdtemp(path.join(process.cwd(), '.tmp-persist-ads-'));
    const host = path.join(base, 'host.txt');
    try {
      await writeFile(host, 'plain\n', 'utf8');
      await assert.rejects(
        () => persistResult('host.txt:hidden', payload, { baseDir: base, allowExternal: true }),
        (error) => error.code === 'PERSIST_ADS',
        'the stream is refused even when path confinement is lifted',
      );
      await assert.rejects(
        () => persistResult(path.join('nested', 'x:y.json'), payload, { baseDir: base }),
        (error) => error.code === 'PERSIST_ADS',
      );
      await assert.rejects(() => readFile(host + ':hidden', 'utf8'), 'no hidden stream was created');
      assert.deepEqual(await readdir(base), ['host.txt'], 'a refused stream leaves no file behind');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  test('Windows device names and device paths are refused, never reported as written', async () => {
    const base = await mkdtemp(path.join(process.cwd(), '.tmp-persist-device-'));
    try {
      for (const name of ['NUL', 'nul.json', 'COM1', 'LPT9.log', 'con.txt', 'NUL.tar.gz']) {
        await assert.rejects(
          () => persistResult(name, payload, { baseDir: base }),
          (error) => error.code === 'PERSIST_DEVICE_PATH',
          name + ' is a reserved device name',
        );
      }
      await assert.rejects(
        () => persistResult('\\\\.\\NUL', payload, { baseDir: base, allowExternal: true }),
        (error) => error.code === 'PERSIST_DEVICE_PATH',
        'the \\\\.\\NUL device namespace is refused even with allowExternalPersist',
      );
      assert.deepEqual(await readdir(base), [], 'a refused device target creates nothing');
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
}
