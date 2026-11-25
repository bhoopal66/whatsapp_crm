/**
 * Client-side path traversal: a value put unencoded into the path of a
 * request ("…/threads/${id}/posts" with an id of "../../x/end?") sends the
 * reader's own, authorised request somewhere else. A link, a file or a row
 * another person writes is enough. So every interpolation in the PATH of
 * an /api/ address is `encodeURIComponent(…)`, whatever it is believed to
 * hold; a list names the few that are not a value.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import ts from 'typescript';
import { describe, expect, it } from 'vitest';

/** `<file> <expression>` → what it is. */
const ALLOWED: Record<string, string> = {
  "src/components/cases/case-page/timeline-tab.tsx withMessages ? '?messages=1' : ''":
    'a fixed query',
  "src/components/groups/group-page.tsx opts?.refresh ? '?refresh=1' : ''":
    'a fixed query',
  'src/components/settings/ai-approved-answers.tsx query':
    'a query (or nothing), its value encoded where it is built',
  'src/components/settings/cases-settings-panel.tsx part':
    'one of the fixed names of the panel',
  'src/components/submission-groups/submission-group-page.tsx path':
    'a fixed name at every call',
  'src/hooks/use-meeting-call.ts path': 'a fixed name at every call',
  'src/lib/media/own-object.ts own.query': 'a parsed ?v= version',
};
const ENCODED = /^(encodeURIComponent|encodedObjectPath)\(/;
const BASE = /^(this\.)?(base|url|api|endpoint)\w*$/i;

export function rawPathValues(file: string, text: string): string[] {
  const tree = ts.createSourceFile(
    file,
    text,
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  );
  const found: string[] = [];
  const visit = (n: ts.Node) => {
    if (ts.isTemplateExpression(n)) {
      let spans = [...n.templateSpans];
      let soFar = n.head.text;
      const first = spans[0];
      const onBase =
        soFar === '' &&
        BASE.test(first.expression.getText()) &&
        first.literal.text.startsWith('/') &&
        spans.length > 1;
      if (onBase) {
        soFar = first.literal.text;
        spans = spans.slice(1);
      }
      if (onBase || soFar.startsWith('/api/')) {
        for (const s of spans) {
          const expr = s.expression.getText().replace(/\s+/g, ' ');
          if (!soFar.includes('?') && !ENCODED.test(expr) && !/ /.test(soFar))
            found.push(`${file} ${expr}`);
          soFar += s.literal.text;
        }
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(tree);
  return found;
}

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory())
      // Route handlers build no browser request.
      return e.name === '__tests__' || p === path.join('src', 'app', 'api')
        ? []
        : sources(p);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
  });
}

/** Server code with a fixed base of its own. */
const SERVER =
  /^src\/lib\/(customer-docs\/nas-worker|media\/own-object-server|web-form\/snippet|whatsapp\/openwa-connect)\.ts$/;

describe('values in the path of an /api/ request', () => {
  it('are encoded', () => {
    const raw = sources('src')
      .filter((f) => !SERVER.test(f))
      .flatMap((f) => rawPathValues(f, readFileSync(f, 'utf8')))
      .filter((f) => !(f in ALLOWED));
    expect(raw).toEqual([]);
  }, 60_000); // parses every source file

  it('sees a plain template, one on a base, and leaves the query alone', () => {
    const at = (code: string) => rawPathValues('x.ts', code);
    expect(at('fetch(`/api/a/${id}/end`)')).toEqual(['x.ts id']);
    expect(at('fetch(`${base}/threads/${t.id}/posts`)')).toEqual(['x.ts t.id']);
    expect(at('fetch(`/api/a/${encodeURIComponent(id)}`)')).toEqual([]);
    expect(at('fetch(`/api/a?x=${y}`)')).toEqual([]);
    expect(at('new Error(`/api/a answered ${res.status}`)')).toEqual([]);
  });
});
