/**
 * Joins the hand-written concepts (`concepts.ts`) with the tables read
 * from the migrations (`extract.ts`) and the PDPL data map, and renders
 * `docs/ontology/ontology.json` and `docs/ontology/README.md`. Pure: the
 * caller reads the files and writes the result (`ontology.test.ts`).
 */

import {
  CONCEPTS,
  DOMAINS,
  RELATIONS,
  domainOf,
  type Cardinality,
  type Concept,
  type DomainId,
  type Relation,
} from './concepts';
import type { OntologyColumn, OntologyTable } from './extract';
import {
  ACTORS,
  EVENTS,
  SCOPES,
  SURFACES,
  TOOLS,
  type Actor,
  type OntologyEvent,
  type Surface,
  type Tool,
  type ToolSurface,
} from './system';

/** Tables outside the migrations that concepts may name. */
export const EXTERNAL_TABLES: Readonly<Record<string, string[]>> = {
  'auth.users': ['id', 'email'],
};

export type Catalogue = Record<string, unknown>;

export interface PersonalInfo {
  link: string;
  class: string;
  erase: string;
}

export interface BuildInput {
  tables: OntologyTable[];
  /** Locale → parsed `messages/<locale>.json`. */
  catalogues: Record<string, Catalogue>;
  /** Table → its PERSONAL entry in `lib/privacy/data-map.ts`. */
  personal: Readonly<Record<string, PersonalInfo>>;
  /** Name of the last migration file read. */
  lastMigration: string;
}

export interface OntologyRelation extends Relation {
  enforcement: 'fk' | 'convention';
}

export interface Ontology {
  version: 1;
  source: { lastMigration: string; tables: number };
  domains: Array<{
    id: DomainId;
    label: string;
    summary: string;
    docs: string[];
    concepts: string[];
    tables: string[];
  }>;
  concepts: Array<
    Omit<Concept, 'labelKey'> & { labels: Record<string, string> }
  >;
  relations: OntologyRelation[];
  actors: Actor[];
  surfaces: Surface[];
  tools: Array<Tool & { surface: ToolSurface }>;
  events: OntologyEvent[];
  scopes: Array<{ scope: string; concepts: string[] }>;
  tables: Array<{
    name: string;
    schema?: string;
    domain: DomainId;
    concept?: string;
    createdIn: string;
    personal?: PersonalInfo;
    columns: OntologyColumn[];
  }>;
}

function tableKey(t: OntologyTable): string {
  return t.schema ? `${t.schema}.${t.name}` : t.name;
}

function lookup(cat: Catalogue, path: string): string | undefined {
  let cur: unknown = cat;
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return typeof cur === 'string' ? cur : undefined;
}

/** `table.column` → [table, column], the table possibly schema-qualified. */
export function splitVia(via: string): [string, string] {
  const i = via.lastIndexOf('.');
  return [via.slice(0, i), via.slice(i + 1)];
}

/** Every problem with the hand-written half, as sentences. */
export function validate(input: BuildInput): string[] {
  const problems: string[] = [];
  const byKey = new Map(input.tables.map((t) => [tableKey(t), t]));
  const columnsOf = (table: string): string[] | undefined =>
    byKey.get(table)?.columns.map((c) => c.name) ?? EXTERNAL_TABLES[table];

  for (const t of input.tables) {
    if (!domainOf(t.name)) problems.push(`table ${tableKey(t)} is in no area`);
  }
  for (const d of DOMAINS) {
    for (const p of d.tables) {
      const hit = input.tables.some((t) =>
        p.endsWith('*') ? t.name.startsWith(p.slice(0, -1)) : t.name === p
      );
      if (!hit)
        problems.push(`area ${d.id} names ${p}, which matches no table`);
    }
  }

  const ids = new Set<string>();
  for (const c of CONCEPTS) {
    if (ids.has(c.id)) problems.push(`concept ${c.id} is named twice`);
    ids.add(c.id);
    const cols = columnsOf(c.table);
    if (!cols) {
      problems.push(
        `concept ${c.id} names table ${c.table}, which does not exist`
      );
      continue;
    }
    for (const a of c.attributes) {
      if (!cols.includes(a))
        problems.push(`concept ${c.id}: ${c.table} has no column ${a}`);
    }
    if (byKey.has(c.table) && domainOf(c.table) !== c.domain) {
      problems.push(
        `concept ${c.id} is in ${c.domain} but its table ${c.table} is in ${domainOf(c.table)}`
      );
    }
    if (c.labelKey) {
      for (const [locale, cat] of Object.entries(input.catalogues)) {
        if (!lookup(cat, c.labelKey)) {
          problems.push(
            `concept ${c.id}: ${locale} has no string ${c.labelKey}`
          );
        }
      }
    }
  }

  for (const r of RELATIONS) {
    const label = `${r.from} ${r.verb} ${r.to}`;
    if (!ids.has(r.from))
      problems.push(`relation "${label}": no concept ${r.from}`);
    if (!ids.has(r.to))
      problems.push(`relation "${label}": no concept ${r.to}`);
    const [table, column] = splitVia(r.via);
    const cols = columnsOf(table);
    if (!cols?.includes(column)) {
      problems.push(`relation "${label}": ${r.via} does not exist`);
    }
  }

  const surfaces = new Set(SURFACES.map((s) => s.id));
  for (const [surface, tools] of Object.entries(TOOLS)) {
    if (!surfaces.has(surface)) problems.push(`tools name surface ${surface}`);
    for (const t of tools) {
      for (const c of t.concepts) {
        if (!ids.has(c))
          problems.push(`tool ${surface}.${t.name}: no concept ${c}`);
      }
      for (const table of t.tables ?? []) {
        if (!byKey.has(table))
          problems.push(`tool ${surface}.${t.name}: no table ${table}`);
      }
      if (!t.concepts.length && !t.tables?.length)
        problems.push(`tool ${surface}.${t.name} names no concept or table`);
    }
  }
  for (const e of EVENTS) {
    if (!ids.has(e.concept))
      problems.push(`event ${e.name}: no concept ${e.concept}`);
  }
  for (const [scope, concepts] of Object.entries(SCOPES)) {
    for (const c of concepts) {
      if (!ids.has(c)) problems.push(`scope ${scope}: no concept ${c}`);
    }
  }
  return problems;
}

function enforcement(
  r: Relation,
  byKey: Map<string, OntologyTable>
): 'fk' | 'convention' {
  const [table, column] = splitVia(r.via);
  const col = byKey.get(table)?.columns.find((c) => c.name === column);
  return col?.references ? 'fk' : 'convention';
}

export function buildOntology(input: BuildInput): Ontology {
  const byKey = new Map(input.tables.map((t) => [tableKey(t), t]));
  const conceptOfTable = new Map(CONCEPTS.map((c) => [c.table, c.id]));
  const locales = Object.keys(input.catalogues).sort();

  return {
    version: 1,
    source: {
      lastMigration: input.lastMigration,
      tables: input.tables.length,
    },
    domains: DOMAINS.map((d) => ({
      id: d.id,
      label: d.label,
      summary: d.summary,
      docs: d.docs,
      concepts: CONCEPTS.filter((c) => c.domain === d.id).map((c) => c.id),
      tables: input.tables
        .filter((t) => domainOf(t.name) === d.id)
        .map(tableKey),
    })),
    concepts: CONCEPTS.map(({ labelKey, ...c }) => {
      const labels: Record<string, string> = {};
      if (labelKey) {
        for (const l of locales) {
          const s = lookup(input.catalogues[l], labelKey);
          if (s) labels[l] = s;
        }
      }
      return { ...c, labels };
    }),
    relations: RELATIONS.map((r) => ({
      ...r,
      enforcement: enforcement(r, byKey),
    })),
    actors: [...ACTORS],
    surfaces: [...SURFACES],
    tools: (Object.keys(TOOLS) as ToolSurface[]).flatMap((surface) =>
      TOOLS[surface].map((t) => ({ surface, ...t }))
    ),
    events: [...EVENTS],
    scopes: Object.entries(SCOPES).map(([scope, concepts]) => ({
      scope,
      concepts: [...concepts],
    })),
    tables: input.tables.map((t) => {
      const key = tableKey(t);
      const concept = conceptOfTable.get(key);
      const personal = input.personal[t.name];
      return {
        name: t.name,
        ...(t.schema ? { schema: t.schema } : {}),
        domain: domainOf(t.name) as DomainId,
        ...(concept ? { concept } : {}),
        createdIn: t.createdIn,
        ...(personal
          ? {
              personal: {
                link: personal.link,
                class: personal.class,
                erase: personal.erase,
              },
            }
          : {}),
        columns: t.columns,
      };
    }),
  };
}

// ---------------------------------------------------------------- Markdown

const ER: Record<Cardinality, string> = {
  'N:1': '}o--||',
  '1:N': '||--o{',
  '1:1': '|o--||',
  'N:M': '}o--o{',
};

/** Text for a Markdown table cell: backslashes first, then pipes. */
export function esc(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function erDiagram(relations: readonly OntologyRelation[]): string {
  const lines = relations.map(
    (r) => `  ${r.from} ${ER[r.cardinality]} ${r.to} : "${r.verb}"`
  );
  return ['```mermaid', 'erDiagram', ...lines, '```'].join('\n');
}

/** The concepts at the centre of the product, for the overview diagram. */
const CORE = new Set([
  'workspace',
  'member',
  'team',
  'contact',
  'whatsapp_number',
  'conversation',
  'message',
  'chat_tag',
  'pipeline_stage',
  'deal',
  'submission_group',
  'case',
  'bank',
  'customer_document',
  'case_file',
  'call',
  'task',
  'deal_room',
]);

export function renderMarkdown(o: Ontology): string {
  const concept = new Map(o.concepts.map((c) => [c.id, c]));
  const out: string[] = [];
  const p = (...lines: string[]) => out.push(...lines);

  p(
    '<!-- Generated by `npm run ontology` from src/lib/ontology/concepts.ts and supabase/migrations. Do not edit by hand. -->',
    '',
    '# Taamul Connect ontology',
    '',
    'What the CRM knows about and how the pieces connect: the business',
    'concepts, the area each lives in, the relationships between them, and',
    'the database tables behind them. The same model is in',
    '[`ontology.json`](./ontology.json) for tools and AI features.',
    '',
    `Built from ${o.source.tables} tables, migrations up to \`${o.source.lastMigration}\`.`,
    'Views (such as `deal_room_roster` and `whatsapp_cost_monthly`) are out of',
    'scope: they read the tables listed here.',
    '',
    '**How to read it.** A *concept* is a thing people talk about (a case, a',
    'deal). Each has one main table. A *relation* reads left to right',
    '("deal *is at* pipeline stage") with its cardinality, and is marked',
    '**FK** when the database enforces it with a foreign key, or',
    '**convention** when only the code keeps it. Every row belongs to one',
    'workspace (`account_id`) and row-level security, not the app, decides',
    'who sees it; the *Who sees it* column names the rule.',
    '',
    '**Keeping it current.** Edit `src/lib/ontology/concepts.ts`, then run',
    '`npm run ontology`. `ontology.test.ts` fails when a new table belongs',
    'to no area, a concept names a missing column, or these files are stale.',
    '',
    '## Overview',
    '',
    erDiagram(o.relations.filter((r) => CORE.has(r.from) && CORE.has(r.to))),
    '',
    '## Areas',
    '',
    '| Area | Concepts | Tables |',
    '| --- | --- | --- |',
    ...o.domains.map(
      (d) =>
        `| [${d.label}](#${slug(d.label)}) | ${d.concepts.length} | ${d.tables.length} |`
    ),
    ''
  );

  for (const d of o.domains) {
    const cs = d.concepts.map((id) => concept.get(id)!);
    const rels = o.relations.filter((r) => d.concepts.includes(r.from));
    p(`## ${d.label}`, '', d.summary, '');
    p(
      `Rules: ${d.docs.map((x) => `[\`${x.split('/').pop()}\`](../../${x})`).join(', ')}`,
      ''
    );
    if (cs.length) {
      p(
        '| Concept | Table | Meaning | Key attributes | Who sees it |',
        '| --- | --- | --- | --- | --- |',
        ...cs.map(
          (c) =>
            `| **${c.name}** | \`${c.table}\` | ${esc(c.definition)} | ${c.attributes.map((a) => `\`${a}\``).join(', ')} | ${esc(c.access ?? '')} |`
        ),
        ''
      );
    }
    if (rels.length) {
      p(
        erDiagram(rels),
        '',
        '| From | Relation | To | Cardinality | Via | Kind | Note |',
        '| --- | --- | --- | --- | --- | --- | --- |',
        ...rels.map(
          (r) =>
            `| ${concept.get(r.from)!.name} | ${r.verb} | ${concept.get(r.to)!.name} | ${r.cardinality} | \`${r.via}\` | ${r.enforcement === 'fk' ? 'FK' : 'convention'} | ${esc(r.note ?? '')} |`
        ),
        ''
      );
    }
    const personal = o.tables.filter(
      (t) => t.domain === d.id && t.personal
    ).length;
    p(
      `<details><summary>${d.tables.length} tables (${personal} hold customer personal data)</summary>`,
      '',
      d.tables
        .map((name) => {
          const t = o.tables.find(
            (x) => (x.schema ? `${x.schema}.${x.name}` : x.name) === name
          )!;
          return `\`${name}\`${t.personal ? ' ●' : ''}`;
        })
        .join(', '),
      '',
      '● personal data under the PDPL data map (`src/lib/privacy/data-map.ts`).',
      '',
      '</details>',
      ''
    );
  }

  renderSystem(o, p);

  const locales = [...new Set(o.concepts.flatMap((c) => Object.keys(c.labels)))]
    .filter((l) => l !== 'en')
    .sort();
  p(
    '## Glossary',
    '',
    'The UI wording comes from the message catalogues (`messages/*.json`);',
    'a blank cell means the screens have no single word for it yet.',
    '',
    `| Term | UI (en) | ${locales.join(' | ')} | Also called | Area |`,
    `| --- | --- | ${locales.map(() => '---').join(' | ')} | --- | --- |`,
    ...[...o.concepts]
      .sort((a, b) => a.name.localeCompare(b.name, 'en'))
      .map(
        (c) =>
          `| ${c.name} | ${c.labels.en ?? ''} | ${locales.map((l) => c.labels[l] ?? '').join(' | ')} | ${(c.synonyms ?? []).join(', ')} | ${o.domains.find((d) => d.id === c.domain)!.label} |`
      ),
    ''
  );
  return out.join('\n');
}

/** Who acts, the ways in, which AI tool reaches which concept, events. */
function renderSystem(o: Ontology, p: (...lines: string[]) => void): void {
  const concept = new Map(o.concepts.map((c) => [c.id, c]));
  const name = (id: string) => concept.get(id)?.name ?? id;
  const toolSurfaces = [...new Set(o.tools.map((t) => t.surface))];
  const surfaceName = (id: string) =>
    o.surfaces.find((s) => s.id === id)?.name ?? id;

  p(
    '## Who acts on the CRM',
    '',
    'People in a role, customers, outside systems on an API key, and the AI bot.',
    'Defined in `src/lib/ontology/system.ts`; the roles match `ACCOUNT_ROLES`.',
    '',
    '| Actor | Kind | What they do |',
    '| --- | --- | --- |',
    ...o.actors.map((a) => `| **${a.name}** | ${a.kind} | ${esc(a.summary)} |`),
    '',
    '## Ways in',
    '',
    '| Way in | Kind | What it is | Rules |',
    '| --- | --- | --- | --- |',
    ...o.surfaces.map(
      (s) =>
        `| **${s.name}** | ${s.kind} | ${esc(s.summary)} | ${s.docs.map((x) => `[\`${x.split('/').pop()}\`](../../${x})`).join(', ')} |`
    ),
    '',
    '## AI tools by concept',
    '',
    'Which concept each AI caller can read (R) or change (W), from the tool',
    'lists its registry holds (`system.test.ts` pins them). An empty row is a',
    'concept no AI caller can reach yet.',
    '',
    `| Concept | ${toolSurfaces.map(surfaceName).join(' | ')} |`,
    `| --- | ${toolSurfaces.map(() => '---').join(' | ')} |`,
    ...o.concepts.map((c) => {
      const cells = toolSurfaces.map((s) => {
        const ts = o.tools.filter(
          (t) => t.surface === s && t.concepts.includes(c.id)
        );
        const rd = ts.some((t) => t.effect === 'read') ? 'R' : '';
        const wr = ts.some((t) => t.effect === 'write') ? 'W' : '';
        return rd + wr;
      });
      return `| ${c.name} | ${cells.join(' | ')} |`;
    }),
    '',
    '<details><summary>Every AI tool</summary>',
    '',
    '| Caller | Tool | Effect | Risk | Concepts |',
    '| --- | --- | --- | --- | --- |',
    ...o.tools.map(
      (t) =>
        `| ${surfaceName(t.surface)} | \`${t.name}\` | ${t.effect} | ${t.risk ?? ''} | ${[...t.concepts.map(name), ...(t.tables ?? []).map((x) => `\`${x}\``)].join(', ')} |`
    ),
    '',
    '</details>',
    '',
    '## Events',
    '',
    'What the CRM announces through outbound webhooks (`WEBHOOK_EVENTS`).',
    '',
    '| Event | Concept | Meaning |',
    '| --- | --- | --- |',
    ...o.events.map(
      (e) => `| \`${e.name}\` | ${name(e.concept)} | ${esc(e.summary)} |`
    ),
    '',
    '## Public API scopes',
    '',
    '| Scope | Concepts |',
    '| --- | --- |',
    ...o.scopes.map(
      (s) => `| \`${s.scope}\` | ${s.concepts.map(name).join(', ')} |`
    ),
    ''
  );
}

function slug(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9 -]/g, '')
    .trim()
    .replace(/ /g, '-');
}
