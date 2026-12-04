import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { AI_PROVIDERS, EMBEDDINGS_PROVIDERS } from './types';
import { AI_DESTINATIONS } from '@/lib/privacy/ai-transfer';

// The AI provider list lives twice: `AI_PROVIDERS` / `AiDestination` in
// TS and the CHECK constraints in SQL (029, 033, 154, 224; 390 added
// 'deepseek'). A provider added on one side only saves in the form and
// then fails the INSERT, or logs a transfer the register refuses. This
// reads the migrations and compares the newest definition of each CHECK
// with the TS list.

const MIGRATIONS = join(process.cwd(), 'supabase', 'migrations');

/** Every CHECK that lists chat providers. */
const PROVIDER_CHECKS = [
  'ai_configs_provider_check',
  'ai_usage_log_provider_check',
  'message_translations_provider_check',
];
/** The PDPL transfer register's destinations (224). */
const DESTINATION_CHECK = 'ai_transfer_log_destination_check';

interface CheckDef {
  name: string;
  file: string;
  /** Offset of the CHECK keyword in the comment-stripped file. */
  at: number;
  values: string[];
}

const CHECK_IN = /CHECK\s*\(\s*(\w+)\s+IN\s*\(([^)]*)\)\s*\)/gi;

function listValues(list: string): string[] {
  return [...list.matchAll(/'([^']*)'/g)].map((m) => m[1]).sort();
}

function stripComments(sql: string): string {
  // Same length, so offsets line up; '--' never occurs inside a string
  // literal in these files.
  return sql.replace(/--[^\n]*/g, (c) => ' '.repeat(c.length));
}

function readMigrations(): { file: string; sql: string }[] {
  return readdirSync(MIGRATIONS)
    .filter((f) => /^\d+_.*\.sql$/.test(f))
    .sort((a, b) => parseInt(a, 10) - parseInt(b, 10) || a.localeCompare(b))
    .map((file) => ({
      file,
      sql: stripComments(readFileSync(join(MIGRATIONS, file), 'utf8')),
    }));
}

/** Named CHECKs (`CONSTRAINT x CHECK (col IN (...))`) and inline column
 *  CHECKs in CREATE TABLE, under Postgres's default name
 *  `<table>_<column>_check`. In file order. */
function checkDefs(files: { file: string; sql: string }[]): CheckDef[] {
  const defs: CheckDef[] = [];
  for (const { file, sql } of files) {
    for (const m of sql.matchAll(
      /CONSTRAINT\s+(\w+)\s+(CHECK\s*\(\s*\w+\s+IN\s*\(([^)]*)\)\s*\))/gi
    )) {
      defs.push({
        name: m[1],
        file,
        at: m.index + m[0].length - m[2].length,
        values: listValues(m[3]),
      });
    }
    for (const t of sql.matchAll(
      /CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:public\.)?(\w+)\s*\(/gi
    )) {
      const start = t.index + t[0].length;
      const end = sql.indexOf('\n);', start);
      const body = sql.slice(start, end === -1 ? undefined : end);
      for (const c of body.matchAll(
        /^[ \t]*(\w+)\s+text\b[^\n]*?\b(CHECK\s*\(\s*(\w+)\s+IN\s*\(([^)]*)\)\s*\))/gim
      )) {
        if (c[1] !== c[3]) continue;
        defs.push({
          name: `${t[1]}_${c[1]}_check`,
          file,
          at: start + c.index + c[0].length - c[2].length,
          values: listValues(c[4]),
        });
      }
    }
  }
  return defs;
}

const files = readMigrations();
const defs = checkDefs(files);

function newest(name: string): CheckDef {
  const all = defs.filter((d) => d.name === name);
  expect(all.length, `no definition of ${name} found`).toBeGreaterThan(0);
  const last = all[all.length - 1];
  // A later file that names the constraint but restates it in a form
  // this parser misses would leave the comparison reading a stale list.
  const lastMention = files.filter(({ sql }) => sql.includes(name)).pop();
  if (lastMention) {
    expect(
      parseInt(lastMention.file, 10),
      `${lastMention.file} names ${name} after its last parsed definition ` +
        `(${last.file}): teach provider-parity.test.ts its form`
    ).toBeLessThanOrEqual(parseInt(last.file, 10));
  }
  return last;
}

describe('AI provider lists: TS ↔ SQL', () => {
  it.each(PROVIDER_CHECKS)(
    'the newest %s lists exactly AI_PROVIDERS',
    (name) => {
      expect(newest(name).values).toEqual([...AI_PROVIDERS].sort());
    }
  );

  it(`the newest ${DESTINATION_CHECK} lists exactly AiDestination`, () => {
    expect(newest(DESTINATION_CHECK).values).toEqual(
      [...AI_DESTINATIONS].sort()
    );
  });

  it('the newest ai_configs_embeddings_provider_check lists exactly EMBEDDINGS_PROVIDERS', () => {
    expect(newest('ai_configs_embeddings_provider_check').values).toEqual(
      [...EMBEDDINGS_PROVIDERS].sort()
    );
  });

  it('every CHECK naming an AI provider is one this test compares', () => {
    const known = new Set(defs.map((d) => `${d.file}:${d.at}`));
    const watched = new Set([...PROVIDER_CHECKS, DESTINATION_CHECK]);
    for (const { file, sql } of files) {
      for (const m of sql.matchAll(CHECK_IN)) {
        if (!listValues(m[2]).includes('anthropic')) continue;
        const def = defs.find((d) => d.file === file && d.at === m.index);
        expect(
          known.has(`${file}:${m.index}`) && def && watched.has(def.name),
          `${file}: a provider CHECK this test does not compare (${m[0]})`
        ).toBe(true);
      }
    }
  });
});
