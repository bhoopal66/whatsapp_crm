// R1, statically: no Jev answer can file anything. The judgment layer
// (src/lib/judge) and its routes (src/app/api/desk/judge, the tray route
// of 250 included) may call only 247's and 250's read / log / decision /
// precision functions, import only an
// allow-list of modules (none of which files, links, sends or changes a
// stage), and never write a table directly. Comments are stripped first,
// so documenting a forbidden name is fine; calling it is not.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const DIRS = ['src/lib/judge', 'src/app/api/desk/judge'];

function files(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(join(ROOT, dir))) {
    const p = join(dir, name);
    if (statSync(join(ROOT, p)).isDirectory()) out.push(...files(p));
    else if (/\.tsx?$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}

const stripComments = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

const SOURCES = DIRS.flatMap(files).map((f) => ({
  file: f,
  code: stripComments(readFileSync(join(ROOT, f), 'utf8')),
}));

/** Every function that files, links, rejects, dedupes, moves or sends. */
const FORBIDDEN_CALLS =
  /\b(intake_file|intake_file_new_case|intake_retag|intake_reject|intake_set_state|intake_apply|intake_submit|desk_tray_file|desk_tray_resolve|desk_tray_dismiss|desk_whatsapp_intake|desk_doc_link|desk_case_open|case_set_stage|case_stage_set|case_open_lead|chat_post_message|sendMessage|sendTemplate|createSystemTaskForCase)\b/;

/** The judge's RPCs: 247's and 250's, nothing else. */
const ALLOWED_RPCS = new Set([
  'desk_jev_settings_get',
  'desk_jev_settings_set',
  'desk_jev_item_input',
  'desk_jev_versions',
  'desk_jev_record',
  'desk_jev_decide_from_item',
  'desk_jev_precision_all',
  'desk_jev_precision_report',
  // 250: tray documents
  'desk_jev_tray_input',
  'desk_jev_tray_versions',
  'desk_jev_tray_record',
  'desk_jev_tray_decide',
]);

const ALLOWED_IMPORTS = [
  /^\.\.?\//,
  /^@\/lib\/judge\//,
  /^@\/lib\/typesafe\/(client|config|redact|checks\/common)$/,
  /^@\/lib\/privacy\/ai-transfer$/,
  /^@\/lib\/ai\/extract-text$/,
  // reads a customer document's bytes inside this install (no writes)
  /^@\/lib\/case-files\/bytes$/,
  /^@\/lib\/tasks\/system$/,
  /^@\/lib\/auth\/account$/,
  /^@\/lib\/desk\/http$/,
  /^@\/lib\/submission-groups\/server$/,
  /^next\/server$/,
  /^@supabase\/supabase-js$/,
  /^@typesafe-ai\/sdk$/,
  /^node:crypto$/,
];

describe('R1: the judge never files', () => {
  it('finds the judge sources', () => {
    expect(SOURCES.map((s) => s.file)).toEqual(
      expect.arrayContaining([
        'src/lib/judge/run.ts',
        'src/lib/judge/jev.ts',
        'src/lib/judge/store.ts',
        'src/app/api/desk/judge/tray/[id]/route.ts',
        'src/app/api/desk/judge/items/[id]/route.ts',
      ])
    );
  });

  it('the byte reader the judge may import writes nothing', () => {
    const code = stripComments(
      readFileSync(join(ROOT, 'src/lib/case-files/bytes.ts'), 'utf8')
    );
    expect(code).not.toMatch(FORBIDDEN_CALLS);
    expect(code).not.toMatch(/\.(insert|upsert|delete|upload|update)\(/);
    expect(code).not.toMatch(/\.rpc\(/);
  });

  it.each(SOURCES.map((s) => [s.file, s.code] as const))(
    '%s calls no filing, linking, stage or send function',
    (_f, code) => {
      expect(code).not.toMatch(FORBIDDEN_CALLS);
    }
  );

  it.each(SOURCES.map((s) => [s.file, s.code] as const))(
    '%s calls only 247 RPCs and writes no table',
    (_f, code) => {
      for (const m of code.matchAll(/rpc\(\s*'([a-z_]+)'/g))
        expect(ALLOWED_RPCS.has(m[1]!), m[1]).toBe(true);
      for (const m of code.matchAll(/this\.call\(\s*'([a-z_]+)'/g))
        expect(ALLOWED_RPCS.has(m[1]!), m[1]).toBe(true);
      expect(code).not.toMatch(/\.from\(\s*['"][a-z_]+['"]\s*\)/);
      // (.update( is also a hash method; a table update needs .from( above)
      expect(code).not.toMatch(/\.(insert|upsert|delete)\(/);
    }
  );

  it.each(SOURCES.map((s) => [s.file, s.code] as const))(
    '%s imports only the allow-list',
    (_f, code) => {
      for (const m of code.matchAll(
        /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g
      ))
        expect(
          ALLOWED_IMPORTS.some((re) => re.test(m[1]!)),
          `${relative(ROOT, _f)} imports ${m[1]}`
        ).toBe(true);
    }
  );

  it('only jev.ts names the provider wire (the SDK and the gateway)', () => {
    for (const s of SOURCES)
      if (s.file !== 'src/lib/judge/jev.ts')
        expect(s.code, s.file).not.toMatch(
          /@typesafe-ai\/sdk|@\/lib\/typesafe\/client/
        );
  });
});
