import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { PERSONAL } from '../privacy/data-map';
import {
  buildOntology,
  renderMarkdown,
  validate,
  type Catalogue,
} from './build';
import { extractSchema } from './extract';

/**
 * The ontology in docs/ontology is generated: this test rebuilds it from
 * the migrations, `concepts.ts`, the message catalogues and the PDPL data
 * map, and fails when the committed copy differs. `npm run ontology`
 * (ONTOLOGY_WRITE=1) writes it instead.
 */

const ROOT = process.cwd();
const MIGRATIONS = join(ROOT, 'supabase/migrations');
const OUT = join(ROOT, 'docs/ontology');
const WRITE = process.env.ONTOLOGY_WRITE === '1';

function input() {
  const names = readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith('.sql'))
    .sort();
  const files = names.map((name) => ({
    name,
    sql: readFileSync(join(MIGRATIONS, name), 'utf8'),
  }));
  const catalogues: Record<string, Catalogue> = {};
  for (const locale of ['en', 'ar', 'ko']) {
    catalogues[locale] = JSON.parse(
      readFileSync(join(ROOT, 'messages', `${locale}.json`), 'utf8')
    ) as Catalogue;
  }
  return {
    tables: extractSchema(files),
    catalogues,
    personal: PERSONAL,
    lastMigration: names[names.length - 1] ?? '',
  };
}

/**
 * Two-space JSON with every flat object (a column, a relation's fields
 * aside) on one line, so the file stays small enough to hand to a model.
 */
function serialise(value: unknown): string {
  return JSON.stringify(value, null, 2).replace(
    /\{\n\s+("[^{}\[\]]*?)\n\s+\}/g,
    (_, inner: string) => `{ ${inner.replace(/,\n\s+/g, ', ')} }`
  );
}

describe('ontology', () => {
  const data = input();

  it('reads every table the PDPL data map knows', () => {
    // data-map.test.ts proves the map covers every CREATE TABLE.
    const names = new Set(data.tables.map((t) => t.name));
    const missing = Object.keys(PERSONAL).filter((t) => !names.has(t));
    expect(missing).toEqual([]);
  });

  it('has no dangling area, concept or relation', () => {
    expect(validate(data)).toEqual([]);
  });

  it('is current in docs/ontology (run `npm run ontology`)', () => {
    const ontology = buildOntology(data);
    const json = `${serialise(ontology)}\n`;
    const md = renderMarkdown(ontology);
    if (WRITE) {
      mkdirSync(OUT, { recursive: true });
      writeFileSync(join(OUT, 'ontology.json'), json);
      writeFileSync(join(OUT, 'README.md'), md);
    }
    expect(readFileSync(join(OUT, 'ontology.json'), 'utf8')).toBe(json);
    expect(readFileSync(join(OUT, 'README.md'), 'utf8')).toBe(md);
  });
});
