import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { npmReadme } from '../scripts/npm-readme.mjs';

const CI_URL = 'https://github.com/palx666/dsh-batch-review/actions/workflows/ci.yml';
const DSH_URL = 'https://github.com/deepseek-ai/deepseek-harness';

test('A22 the npm README replaces both external badges with plain text links and keeps the rest', async () => {
  for (const [file, lang, label] of [
    ['README.md', 'zh', 'CI 状态'],
    ['README.en.md', 'en', 'CI status'],
  ]) {
    const source = await readFile(new URL('../' + file, import.meta.url), 'utf8');
    const lines = source.split('\n');
    const output = npmReadme(source, lang);
    const converted = output.split('\n');
    assert.equal(converted[2].replace(/\r$/, ''), `[${label}](${CI_URL}) · [Powered by DeepSeek Harness](${DSH_URL})`);
    if (lines[2].endsWith('\r')) {
      assert.ok(converted[2].endsWith('\r'), 'the checkout line ending (CRLF) is preserved');
    }
    assert.equal(converted.length, lines.length, 'no line is added or lost');
    assert.deepEqual(converted.slice(0, 2), lines.slice(0, 2));
    assert.deepEqual(converted.slice(3), lines.slice(3), 'the rest of the document is untouched');
    assert.doesNotMatch(output, /!\[|<img\b|img\.shields\.io/i, 'npm CSP allows same-origin images only');
  }
});

test('A22 the npm README converter fails loudly when the badge layout changes or an image remains', async () => {
  assert.throws(() => npmReadme('# No badge here\n', 'zh'), /no badge line/);
  const source = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  const badge = source.split('\n')[2];
  assert.throws(() => npmReadme(`# T\n\n${badge}\n\n![shot](assets/shot.png)\n`, 'zh'), /image remains/);
  assert.throws(() => npmReadme('# T\n\n![ci only](https://img.shields.io/x)\n', 'zh'), /badge line changed/);
  assert.throws(() => npmReadme(`# T\n\n${badge}\n`, 'fr'), /unsupported language/);
});
