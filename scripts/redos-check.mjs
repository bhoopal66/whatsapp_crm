#!/usr/bin/env node
/**
 * Every regex literal in src/ (tests and test fakes aside) through
 * `recheck`: fails on one that can backtrack super-linearly and is not in
 * ALLOW. Run by hand: `node scripts/redos-check.mjs` (docs/security.md).
 * recheck is fetched with npx, it is not a dependency. Patterns built with
 * `new RegExp(template)` are not seen; src/lib/text/linear.test.ts times
 * those.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const ts = createRequire(path.join(root, 'package.json'))('typescript');

/** Start of the source → why it may stay. */
const ALLOW = new Map([
  [
    String.raw`^\s*(?:at\s+)?(?:async\s+)?(?:new\s+)?`,
    'client-errors.ts: run on lines of at most 1,000 characters',
  ],
  [String.raw`url\(\s*(['"]?)`, "popout.ts: the app's own stylesheets"],
  [String.raw`already.{0,200}registered`, 'bounded; a provider error text'],
  [
    String.raw`(?:[a-z][a-z0-9+.-]{0,40}:\/\/`,
    'kb/learn.ts: bounded at 40 characters a start',
  ],
  [
    String.raw`(?:\b(?:otp|pin|cvv2?`,
    'memory, vault: words bounded at 64; timed in linear.test.ts',
  ],
  [
    String.raw`(\btrade\s+licen[cs]e`,
    'typesafe/redact.ts: look-ahead bounded at 200; timed',
  ],
  [
    String.raw`\+\s?\d{1,3}[\s.\-]*(?:`,
    'typesafe/redact.ts: every count bounded (recheck times out); timed',
  ],
  [
    String.raw`\b(salar(y|ies)|pay ?package`,
    'hr guardrails: starts only at a word (recheck may time out)',
  ],
]);

const found = new Map();
(function walk(dir) {
  for (const f of readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, f.name);
    if (f.isDirectory()) walk(p);
    else if (
      /\.tsx?$/.test(f.name) &&
      !/\.test\.tsx?$|^(test|fake)-db\.ts$/.test(f.name)
    ) {
      const sf = ts.createSourceFile(
        p,
        readFileSync(p, 'utf8'),
        ts.ScriptTarget.Latest,
        true
      );
      const visit = (n) => {
        if (n.kind === ts.SyntaxKind.RegularExpressionLiteral) {
          const text = n.getText();
          const at = `${path.relative(root, p)}:${
            sf.getLineAndCharacterOfPosition(n.getStart()).line + 1
          }`;
          found.set(text, [...(found.get(text) ?? []), at]);
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
  }
})(path.join(root, 'src'));

// The worker runs where npx put recheck; patterns come in on stdin.
const worker = `
const { check } = require(require.resolve('recheck', { paths: process.env.PATH.split(':').map((p) => p + '/..') }));
(async () => {
  const list = JSON.parse(require('fs').readFileSync(0, 'utf8'));
  const bad = [];
  let i = 0;
  await Promise.all([1, 2, 3].map(async () => {
    while (i < list.length) {
      const text = list[i++];
      const k = text.lastIndexOf('/');
      const r = await check(text.slice(1, k), text.slice(k + 1), { timeout: 8000 });
      if (r.status !== 'safe') bad.push([text, r.status, r.complexity?.summary ?? '']);
    }
  }));
  console.log(JSON.stringify(bad));
  process.exit(0);
})();`;
const out = execFileSync(
  'npx',
  ['--yes', '--package=recheck@4', '--', 'node', '-e', worker],
  { input: JSON.stringify([...found.keys()]), maxBuffer: 1 << 26 }
);

let failed = 0;
for (const [text, status, why] of JSON.parse(out.toString())) {
  const reason = [...ALLOW].find(([s]) => text.slice(1).startsWith(s))?.[1];
  if (!reason) failed++;
  console.log(
    `${reason ? 'allowed' : 'FAIL   '} ${status} ${why} ${found.get(text)[0]}`,
    reason ? `(${reason})` : text.slice(0, 120)
  );
}
console.log(`${found.size} patterns, ${failed} not allowed`);
process.exit(failed ? 1 : 0);
