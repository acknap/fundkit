// Spec v3, D-R1 (criterion 12): the README is short, and its reference material lives in docs/.
// Every relative link and #anchor in README.md, AGENTS.md and docs/*.md resolves (GitHub's heading
// slugs), and every pointer to a documentation section in the code (`docs/x.md, section "Title"`,
// as tool results carry them in `unblock`) names a heading that exists.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DOCS = path.join(ROOT, 'docs');
const MARKDOWN = [
  'README.md',
  'AGENTS.md',
  ...fs
    .readdirSync(DOCS)
    .filter((name) => name.endsWith('.md'))
    .map((name) => `docs/${name}`),
];

/** The lines of a Markdown file outside fenced code blocks. */
function proseLines(text) {
  let fenced = false;
  return text.split('\n').filter((line) => {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
      return false;
    }
    return !fenced;
  });
}

/** GitHub's anchor for a heading's text: lower case, punctuation removed, each space a hyphen. */
function slug(heading) {
  return heading
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replace(/\s/g, '-');
}

/** The headings of a Markdown file, and their anchors (a repeated slug gets -1, -2, ...). */
function headings(file) {
  const titles = [];
  const anchors = new Set();
  const seen = new Map();
  for (const line of proseLines(fs.readFileSync(file, 'utf8'))) {
    const match = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    titles.push(match[1]);
    const base = slug(match[1]);
    const count = seen.get(base) ?? 0;
    anchors.add(count === 0 ? base : `${base}-${count}`);
    seen.set(base, count + 1);
  }
  return { titles, anchors };
}

/** Every Markdown link target in a file, outside code spans and fenced blocks. */
function links(file) {
  const targets = [];
  for (const line of proseLines(fs.readFileSync(file, 'utf8'))) {
    const prose = line.replace(/`[^`]*`/g, '');
    for (const match of prose.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) targets.push(match[1]);
  }
  return targets;
}

test('slug: GitHub heading anchors', () => {
  assert.equal(slug('Unblocking a held wallet'), 'unblocking-a-held-wallet');
  assert.equal(slug('Deposit lookup (slice 2)'), 'deposit-lookup-slice-2');
  assert.equal(slug('Secrets (Doppler)'), 'secrets-doppler');
  assert.equal(
    slug('Too little BNB or ETH for the network fee'),
    'too-little-bnb-or-eth-for-the-network-fee',
  );
  assert.equal(slug('`topup_status` and ...'), 'topup_status-and-');
});

test('every relative link and anchor in README.md, AGENTS.md and docs/*.md resolves', () => {
  assert.ok(MARKDOWN.length >= 4, MARKDOWN.join(', '));
  const broken = [];
  let checked = 0;
  for (const name of MARKDOWN) {
    const file = path.join(ROOT, name);
    for (const target of links(file)) {
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      checked += 1;
      const [pathPart, anchor] = target.split('#');
      const resolved = pathPart ? path.resolve(path.dirname(file), pathPart) : file;
      if (!resolved.startsWith(ROOT) || !fs.existsSync(resolved)) {
        broken.push(`${name}: ${target} (no such file)`);
        continue;
      }
      if (anchor === undefined) continue;
      if (!resolved.endsWith('.md')) {
        broken.push(`${name}: ${target} (an anchor into a file that is not Markdown)`);
        continue;
      }
      if (!headings(resolved).anchors.has(anchor)) broken.push(`${name}: ${target} (no such heading)`);
    }
  }
  assert.ok(checked >= 20, `checked ${checked} links`);
  assert.deepEqual(broken, []);
});

/** Every file under `dir` with one of `extensions`. */
function filesUnder(dir, extensions) {
  return fs
    .readdirSync(dir, { recursive: true })
    .map((name) => path.join(dir, String(name)))
    .filter((file) => extensions.some((extension) => file.endsWith(extension)));
}

test('every pointer to a documentation section in the code and AGENTS.md names an existing heading', () => {
  const sources = [
    ...filesUnder(path.join(ROOT, 'src'), ['.mjs']),
    ...filesUnder(path.join(ROOT, 'bin'), ['.mjs']),
    path.join(ROOT, 'AGENTS.md'),
  ];
  const broken = [];
  let checked = 0;
  for (const file of sources) {
    const text = fs.readFileSync(file, 'utf8');
    // README pointers by section name are gone: the README links to docs/ instead.
    for (const match of text.matchAll(/README(?:\.md)?\s*,\s*(?:section\s+)?"([^"]+)"/g)) {
      broken.push(`${path.relative(ROOT, file)}: README section "${match[1]}"`);
    }
    for (const match of text.matchAll(/(docs\/[\w-]+\.md)\s*,\s*(?:section\s+)?"([^"]+)"/g)) {
      checked += 1;
      const doc = path.join(ROOT, match[1]);
      if (!fs.existsSync(doc) || !headings(doc).titles.includes(match[2])) {
        broken.push(`${path.relative(ROOT, file)}: ${match[1]}, section "${match[2]}"`);
      }
    }
  }
  assert.ok(checked >= 5, `checked ${checked} pointers`);
  assert.deepEqual(broken, []);
});

test('the README is at most 150 lines', () => {
  const lines = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').split('\n');
  const count = lines.at(-1) === '' ? lines.length - 1 : lines.length;
  assert.ok(count <= 150, `README.md has ${count} lines`);
});
