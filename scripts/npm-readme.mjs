// A22: npm renders package READMEs under a CSP that only allows same-origin
// images, so the shields.io badges are broken there. npm reads README.md from
// the published tarball, while GitHub keeps the real badges. This script is
// run only in the publish workflow (right before npm publish): it rewrites the
// two README files in the CI checkout and replaces the badge images with plain
// text links. The committed READMEs are never changed.
//
// Usage: node scripts/npm-readme.mjs
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CI_URL = 'https://github.com/palx666/dsh-batch-review/actions/workflows/ci.yml';
const DSH_URL = 'https://github.com/deepseek-ai/deepseek-harness';
/** The README's top badge line: CI badge link, space, dsh badge link. */
const BADGE_LINE = /^\[!\[ci\]\(https:\/\/img\.shields\.io\/[^)]+\)\]\((https:\/\/github\.com\/[^)]+\/actions\/workflows\/ci\.yml)\) \[!\[\]\(https:\/\/img\.shields\.io\/[^)]+\)\]\((https:\/\/github\.com\/deepseek-ai\/deepseek-harness)\)$/;
const LABELS = { zh: 'CI 状态', en: 'CI status' };

/**
 * Return `source` ready for npm: the badge line becomes text links, and any
 * other image left behind is an error (npm's CSP would break it too).
 *
 * @param {string} source README markdown
 * @param {'zh'|'en'} [lang] label language for the CI link
 * @returns {string}
 */
export function npmReadme(source, lang = 'zh') {
  if (!Object.hasOwn(LABELS, lang)) throw new Error('npm-readme: unsupported language ' + String(lang));
  const lines = source.split('\n');
  const index = lines.findIndex((line) => line.includes('img.shields.io'));
  if (index === -1) throw new Error('npm-readme: the README has no badge line to convert');
  const cr = lines[index].endsWith('\r') ? '\r' : '';
  const line = cr === '' ? lines[index] : lines[index].slice(0, -1);
  const match = BADGE_LINE.exec(line);
  if (match === null) throw new Error('npm-readme: the badge line changed; update the converter');
  lines[index] = `[${LABELS[lang]}](${match[1]}) · [Powered by DeepSeek Harness](${match[2]})${cr}`;
  const output = lines.join('\n');
  if (/!\[|<img\b/i.test(output)) throw new Error('npm-readme: an image remains in the npm README');
  return output;
}

const TARGETS = [['README.md', 'zh'], ['README.en.md', 'en']];

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const [name, lang] of TARGETS) {
    const file = path.join(root, name);
    const before = readFileSync(file, 'utf8');
    writeFileSync(file, npmReadme(before, lang), 'utf8');
    console.log(`npm-readme: converted ${name}`);
  }
}

if (process.argv[1] !== undefined
  && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url) {
  main();
}
