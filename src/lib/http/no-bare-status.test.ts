import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * "HTTP 502" or "Failed to fetch" on a screen tells a person nothing: what
 * the browser runs words a failure with `useFailureWords`. An error made of
 * a status may still be thrown where the `catch` has a text of its own.
 */
const ROOT = join(__dirname, '../..');

function* clientSources(dir: string): Generator<string> {
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const path = `${dir}/${entry.name}`;
    if (path === 'app/api') continue;
    if (entry.isDirectory()) yield* clientSources(path);
    else if (/\.tsx?$/.test(path) && !/\.test\.tsx?$/.test(path)) yield path;
  }
}

const sources = ['app', 'components', 'hooks']
  .flatMap((dir) => [...clientSources(dir)])
  .map((path) => ({ path, text: readFileSync(join(ROOT, path), 'utf8') }));

const RES = String.raw`\b\w*[rR]es(?:ponse)?\.status\b`;
const MADE_OF_STATUS = new RegExp(
  String.raw`new Error\((?:String\(${RES}\)|\`[^\`]*\$\{${RES}\}[^\`]*\`)\)`,
  'g'
);

/** `path: line` of every line that matches, without the thrown errors. */
const lines = (pattern: RegExp, except: Record<string, string> = {}) =>
  sources
    .filter(({ path }) => !(path in except))
    .flatMap(({ path, text }) =>
      text
        .replace(MADE_OF_STATUS, 'new Error()')
        .split('\n')
        .filter((line) => pattern.test(line))
        .map((line) => `${path}: ${line.trim()}`)
    );

describe('what a screen says of a failed request', () => {
  it('is looked for in the whole of the client', () => {
    expect(sources.length).toBeGreaterThan(400);
  });

  it('is never a bare HTTP status', () => {
    const shown = new RegExp(
      [
        String.raw`\$\{${RES}\}`,
        String.raw`String\(${RES}\)`,
        String.raw`(?:\?\?|\|\|)\s*${RES}(?!\s*[=!<>])`,
        String.raw`\bt\w*\([^)]*${RES}\s*\}\)`,
        String.raw`\.statusText\b`,
      ].join('|')
    );
    expect(
      lines(shown, {
        'hooks/use-meeting-call.ts': 'a code its screen puts into words',
      })
    ).toEqual([]);
  });

  it('is never an error made of a status', () => {
    // failureWords says a plain Error's own message: it has to be words.
    expect(
      sources
        .filter(({ text }) => text.includes('useFailureWords('))
        .filter(({ text }) => text.match(MADE_OF_STATUS))
        .map(({ path }) => path)
    ).toEqual([]);
  });

  it("is never the browser's own error", () => {
    expect(
      lines(
        /(\w+) instanceof Error\s*(?:&&[^?]*)?\?\s*\1\.message|toast\.error\(\s*(?:err|e|error)\.message|\((?:err|e|error) as Error\)\.message/,
        {
          'components/pbx/in-call-panel.tsx': "the softphone's own reason",
          'components/pbx/incoming-call-card.tsx': "the softphone's own reason",
          'components/pbx/softphone-mount.tsx': "the softphone's own reason",
          'hooks/use-auth.tsx': 'a line for support, under words of ours',
        }
      )
    ).toEqual([]);
  });
});
