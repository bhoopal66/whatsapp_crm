/**
 * One object per migration file that only that file brings into being, so
 * the app can ask a database which files it is missing (docs/monitoring.md,
 * "Is the database up to date?"). Migrations are applied by hand and the
 * ledger (364) records only what `scripts/apply-migrations.sh` applied, so
 * the database itself is the only record that holds for every apply.
 *
 * For each file, in this order of preference: a table it creates, else a
 * function whose name no earlier file used, else a column it adds to an
 * existing table; and only an object the whole stack still leaves in place
 * (a later DROP or RENAME rules it out). A file with none of these (one
 * that only restates functions, grants or policies) is listed as
 * unchecked. Pure: `markers.test.ts` replays `supabase/migrations` and
 * compares with the committed `expected-markers.json`, and the Migrations
 * workflow asks a clean replay whether every marker is there.
 */
import { blankBodies, extractSchema, stripComments } from '../ontology/extract';

export type MarkerKind = 'table' | 'function' | 'column';

export interface SchemaMarker {
  /** The migration file, e.g. `457_wa_group_create_pace.sql`. */
  file: string;
  kind: MarkerKind;
  schema: string;
  /** Table or function name. */
  name: string;
  /** For `column`: the column on `name`. */
  column?: string;
}

export interface MarkerSet {
  markers: SchemaMarker[];
  /** Files with no object of their own to look for. */
  unchecked: string[];
}

const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const QUALIFIED = String.raw`(?:${IDENT}\s*\.\s*)?${IDENT}`;

function split(raw: string): { schema: string; name: string } {
  const parts = raw
    .split('.')
    .map((p) => p.trim().replace(/"/g, '').toLowerCase());
  const name = parts.pop() as string;
  return { schema: parts[0] ?? 'public', name };
}

const fnKey = (schema: string, name: string) => `${schema}.${name}`;

/** Temporary or session objects: never left behind. */
const transient = (schema: string, name: string) =>
  schema === 'pg_temp' || /^(tmp|temp)_/.test(name);

export function extractMarkers(
  files: ReadonlyArray<{ name: string; sql: string }>
): MarkerSet {
  const sorted = [...files].sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );

  // Tables and their columns as the whole stack leaves them.
  const finalTables = new Map<string, Set<string>>();
  const tableBorn = new Map<string, string>();
  for (const t of extractSchema(sorted)) {
    const schema = t.schema ?? 'public';
    finalTables.set(
      fnKey(schema, t.name),
      new Set(t.columns.map((c) => c.name))
    );
    tableBorn.set(fnKey(schema, t.name), t.createdIn);
  }

  // Functions: first file to use a name, and whether one still exists.
  const fnFirst = new Map<string, string>();
  const fnAlive = new Map<string, boolean>();
  // Columns: first file to add (table, column) with ALTER TABLE.
  const colFirst = new Map<string, string>();

  const perFile = new Map<
    string,
    { functions: string[]; columns: Array<[string, string]> }
  >();

  const re = new RegExp(
    String.raw`create\s+(?:or\s+replace\s+)?function\s+(${QUALIFIED})\s*\(` +
      String.raw`|drop\s+function\s+(?:if\s+exists\s+)?(${QUALIFIED})` +
      String.raw`|alter\s+function\s+(${QUALIFIED})\s*(?:\([^)]*\))?\s*rename\s+to\s+(${IDENT})` +
      String.raw`|alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(${QUALIFIED})\s+([^;]*);`,
    'gi'
  );

  for (const file of sorted) {
    const own = {
      functions: [] as string[],
      columns: [] as Array<[string, string]>,
    };
    perFile.set(file.name, own);
    const sql = blankBodies(stripComments(file.sql));
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(sql))) {
      if (m[1]) {
        const { schema, name } = split(m[1]);
        if (transient(schema, name)) continue;
        const k = fnKey(schema, name);
        fnAlive.set(k, true);
        if (!fnFirst.has(k)) {
          fnFirst.set(k, file.name);
          own.functions.push(k);
        }
      } else if (m[2]) {
        const { schema, name } = split(m[2]);
        fnAlive.set(fnKey(schema, name), false);
      } else if (m[3]) {
        const from = split(m[3]);
        fnAlive.set(fnKey(from.schema, from.name), false);
        const to = fnKey(from.schema, split(m[4]).name);
        fnAlive.set(to, true);
        if (!fnFirst.has(to)) {
          fnFirst.set(to, file.name);
          own.functions.push(to);
        }
      } else if (m[5]) {
        const { schema, name } = split(m[5]);
        const add = new RegExp(
          String.raw`(?:^|,)\s*add\s+column\s+(?:if\s+not\s+exists\s+)?(${IDENT})`,
          'gi'
        );
        let a: RegExpExecArray | null;
        while ((a = add.exec(m[6]))) {
          const col = a[1].replace(/"/g, '').toLowerCase();
          const k = `${fnKey(schema, name)}.${col}`;
          if (colFirst.has(k)) continue;
          colFirst.set(k, file.name);
          own.columns.push([fnKey(schema, name), col]);
        }
      }
    }
  }

  const markers: SchemaMarker[] = [];
  const unchecked: string[] = [];
  for (const file of sorted) {
    const own = perFile.get(file.name)!;
    const table = [...tableBorn.entries()].find(([, f]) => f === file.name);
    if (table) {
      const { schema, name } = split(table[0]);
      markers.push({ file: file.name, kind: 'table', schema, name });
      continue;
    }
    const fn = own.functions.find((k) => fnAlive.get(k));
    if (fn) {
      const { schema, name } = split(fn);
      markers.push({ file: file.name, kind: 'function', schema, name });
      continue;
    }
    const col = own.columns.find(
      ([t, c]) =>
        tableBorn.get(t) !== undefined &&
        tableBorn.get(t)! < file.name &&
        finalTables.get(t)?.has(c)
    );
    if (col) {
      const { schema, name } = split(col[0]);
      markers.push({
        file: file.name,
        kind: 'column',
        schema,
        name,
        column: col[1],
      });
      continue;
    }
    unchecked.push(file.name);
  }
  return { markers, unchecked };
}
