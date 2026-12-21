/**
 * Reads the migration stack as text and returns the tables it leaves
 * behind: their columns and the foreign keys between them. Pure (no I/O)
 * so `ontology.test.ts` can replay `supabase/migrations` and compare the
 * result with the committed `docs/ontology/ontology.json`.
 *
 * It understands the statements this repo's migrations use: CREATE TABLE,
 * ALTER TABLE … ADD / DROP / RENAME COLUMN, ADD CONSTRAINT … FOREIGN KEY,
 * RENAME TO and DROP TABLE. It is a reader for documentation, not a SQL
 * parser: anything it does not recognise is skipped.
 */

export interface OntologyColumn {
  name: string;
  type: string;
  /** `table.column` this column references, when it is a foreign key. */
  references?: string;
}

export interface OntologyTable {
  name: string;
  /** Schema when not `public` (`private`, …). */
  schema?: string;
  /** First migration file that creates it. */
  createdIn: string;
  columns: OntologyColumn[];
}

const IDENT = String.raw`(?:"[^"]+"|[A-Za-z_][A-Za-z0-9_$]*)`;
const QUALIFIED = String.raw`(?:${IDENT}\.)?${IDENT}`;

/** `public.foo` → { schema: undefined, name: 'foo' }. */
function splitName(raw: string): { schema?: string; name: string } {
  const parts = raw.split('.').map((p) => p.replace(/"/g, '').toLowerCase());
  const name = parts.pop() as string;
  const schema = parts[0];
  return schema && schema !== 'public' ? { schema, name } : { name };
}

function key(raw: string): string {
  const { schema, name } = splitName(raw);
  return schema ? `${schema}.${name}` : name;
}

/** Drops `--` line comments and block comments; keeps string literals. */
export function stripComments(sql: string): string {
  let out = '';
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'") {
      const end = sql.indexOf("'", i + 1);
      const stop = end === -1 ? sql.length : end + 1;
      out += sql.slice(i, stop);
      i = stop;
    } else if (c === '$') {
      // Dollar-quoted body: copy through to the matching tag.
      const tag = /^\$[A-Za-z_0-9]*\$/.exec(sql.slice(i));
      if (!tag) {
        out += c;
        i += 1;
        continue;
      }
      const end = sql.indexOf(tag[0], i + tag[0].length);
      const stop = end === -1 ? sql.length : end + tag[0].length;
      out += sql.slice(i, stop);
      i = stop;
    } else if (c === '-' && sql[i + 1] === '-') {
      const end = sql.indexOf('\n', i);
      i = end === -1 ? sql.length : end;
    } else if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      i = end === -1 ? sql.length : end + 2;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/**
 * Blanks function bodies so DDL a function would run later is not read.
 * A `DO` block runs while the migration applies, so its body is kept
 * (columns and foreign keys are often added inside one, behind an IF);
 * functions declared inside it are still blanked.
 */
export function blankBodies(sql: string): string {
  return sql.replace(
    /(\$[A-Za-z_0-9]*\$)([\s\S]*?)\1/g,
    (whole: string, _tag: string, body: string, offset: number) =>
      /\bdo\s*$/i.test(sql.slice(Math.max(0, offset - 12), offset))
        ? ` ${blankBodies(stripComments(body))} `
        : "''"
  );
}

/** Index of the parenthesis closing the one at `open`. */
function closeParen(sql: string, open: number): number {
  let depth = 0;
  for (let i = open; i < sql.length; i += 1) {
    const c = sql[i];
    if (c === "'") {
      const end = sql.indexOf("'", i + 1);
      i = end === -1 ? sql.length : end;
    } else if (c === '(') depth += 1;
    else if (c === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** Splits on commas outside parentheses and quotes. */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (c === "'") {
      const end = body.indexOf("'", i + 1);
      i = end === -1 ? body.length : end;
    } else if (c === '(') depth += 1;
    else if (c === ')') depth -= 1;
    else if (c === ',' && depth === 0) {
      parts.push(body.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(body.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean);
}

const CONSTRAINT_START =
  /^(constraint|primary\s+key|unique|check|foreign\s+key|exclude|like)\b/i;
const TYPE_STOP =
  /\s+(not\s+null|null|default|primary\s+key|references|unique|check|constraint|generated|collate)\b/i;
const REF = new RegExp(
  String.raw`references\s+(${QUALIFIED})\s*(?:\(\s*(${IDENT})\s*\))?`,
  'i'
);

function refTarget(m: RegExpExecArray): string {
  const col = m[2] ? m[2].replace(/"/g, '').toLowerCase() : 'id';
  return `${key(m[1])}.${col}`;
}

function parseColumn(def: string): OntologyColumn | null {
  const m = new RegExp(String.raw`^(${IDENT})\s+([\s\S]+)$`).exec(def);
  if (!m) return null;
  const name = m[1].replace(/"/g, '').toLowerCase();
  const rest = m[2].replace(/\s+/g, ' ').trim();
  const stop = TYPE_STOP.exec(` ${rest}`);
  const type = (stop ? ` ${rest}`.slice(0, stop.index) : ` ${rest}`)
    .trim()
    .toLowerCase();
  const col: OntologyColumn = { name, type };
  const ref = REF.exec(rest);
  if (ref) col.references = refTarget(ref);
  return col;
}

function identList(raw: string): string[] {
  return raw
    .split(',')
    .map((p) => p.trim().replace(/"/g, '').toLowerCase())
    .filter(Boolean);
}

/**
 * A table-level FOREIGN KEY, single or composite. A composite key that
 * scopes by `account_id` (`(group_id, account_id) REFERENCES
 * submission_groups (id, account_id)`) marks each column with its
 * partner; the `account_id` pair itself is left alone, since every
 * table already belongs to an account.
 */
/**
 * Foreign-key constraint name → the [column, target] pairs it declares,
 * per table, so a later DROP CONSTRAINT can be replayed. A column may
 * carry more than one key; `references` shows the first still standing.
 */
const fkNames = new WeakMap<
  OntologyTable,
  Map<string, Array<[string, string]>>
>();

function nameFk(
  table: OntologyTable,
  name: string,
  pairs: Array<[string, string]>
): void {
  let names = fkNames.get(table);
  if (!names) fkNames.set(table, (names = new Map()));
  names.set(name.replace(/"/g, '').toLowerCase(), pairs);
}

/** Inline REFERENCES get Postgres's default name, `<table>_<column>_fkey`. */
function nameInlineFk(table: OntologyTable, col: OntologyColumn): void {
  if (col.references) {
    nameFk(table, `${table.name}_${col.name}_fkey`, [
      [col.name, col.references],
    ]);
  }
}

function dropFk(table: OntologyTable, rawName: string): void {
  const names = fkNames.get(table);
  const name = rawName.replace(/"/g, '').toLowerCase();
  const pairs = names?.get(name);
  if (!names || !pairs) return;
  names.delete(name);
  for (const [colName] of pairs) {
    const col = table.columns.find((c) => c.name === colName);
    if (!col) continue;
    delete col.references;
    for (const other of names.values()) {
      const hit = other.find(([c]) => c === colName);
      if (hit) {
        col.references = hit[1];
        break;
      }
    }
  }
}

function applyTableFk(table: OntologyTable, def: string): void {
  const fk = new RegExp(
    String.raw`foreign\s+key\s*\(([^)]*)\)\s*references\s+(${QUALIFIED})\s*(?:\(([^)]*)\))?`,
    'i'
  ).exec(def);
  if (!fk) return;
  const from = identList(fk[1]);
  const to = fk[3] ? identList(fk[3]) : from.length === 1 ? ['id'] : [];
  if (to.length !== from.length) return;
  const named = new RegExp(
    String.raw`constraint\s+(${IDENT})\s+foreign\s+key`,
    'i'
  ).exec(def);
  const pairs: Array<[string, string]> = [];
  from.forEach((colName, i) => {
    if (colName === 'account_id' && to[i] === 'account_id') return;
    const target = `${key(fk[2])}.${to[i]}`;
    pairs.push([colName, target]);
    const col = table.columns.find((c) => c.name === colName);
    if (col && !col.references) col.references = target;
  });
  nameFk(
    table,
    named ? named[1] : `${table.name}_${from.join('_')}_fkey`,
    pairs
  );
}

/**
 * Replays the migration files, in the order given, and returns the
 * tables that exist at the end, sorted by key.
 */
export function extractSchema(
  files: ReadonlyArray<{ name: string; sql: string }>
): OntologyTable[] {
  const tables = new Map<string, OntologyTable>();
  const stmtRe = new RegExp(
    String.raw`create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?(${QUALIFIED})\s*\(` +
      String.raw`|alter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?(${QUALIFIED})\s+([^;]*);` +
      String.raw`|drop\s+table\s+(?:if\s+exists\s+)?([^;]*);`,
    'gi'
  );

  for (const file of files) {
    const sql = blankBodies(stripComments(file.sql));
    stmtRe.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = stmtRe.exec(sql))) {
      if (m[1]) {
        const open = m.index + m[0].length - 1;
        const close = closeParen(sql, open);
        if (close === -1) continue;
        stmtRe.lastIndex = close;
        const k = key(m[1]);
        if (k.startsWith('pg_temp.') || /^(tmp|temp)_/.test(k)) continue;
        if (tables.has(k)) continue; // IF NOT EXISTS: first one wins
        const { schema, name } = splitName(m[1]);
        const table: OntologyTable = {
          name,
          ...(schema ? { schema } : {}),
          createdIn: file.name,
          columns: [],
        };
        const defs = splitTopLevel(sql.slice(open + 1, close));
        for (const def of defs) {
          if (CONSTRAINT_START.test(def)) continue;
          const col = parseColumn(def);
          if (col) {
            table.columns.push(col);
            nameInlineFk(table, col);
          }
        }
        for (const def of defs) applyTableFk(table, def);
        tables.set(k, table);
      } else if (m[2]) {
        applyAlter(tables, key(m[2]), m[3]);
      } else if (m[4]) {
        for (const raw of m[4]
          .replace(/\b(cascade|restrict)\b/gi, '')
          .split(',')) {
          const name = raw.trim();
          if (name) tables.delete(key(name));
        }
      }
    }
  }
  return [...tables.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, t]) => t);
}

function applyAlter(
  tables: Map<string, OntologyTable>,
  k: string,
  body: string
): void {
  const table = tables.get(k);
  if (!table) return;
  const renameTable = new RegExp(
    String.raw`^rename\s+to\s+(${IDENT})`,
    'i'
  ).exec(body.trim());
  if (renameTable) {
    tables.delete(k);
    table.name = renameTable[1].replace(/"/g, '').toLowerCase();
    tables.set(
      table.schema ? `${table.schema}.${table.name}` : table.name,
      table
    );
    return;
  }
  const renameCol = new RegExp(
    String.raw`^rename\s+(?:column\s+)?(${IDENT})\s+to\s+(${IDENT})`,
    'i'
  ).exec(body.trim());
  if (renameCol) {
    const from = renameCol[1].replace(/"/g, '').toLowerCase();
    const col = table.columns.find((c) => c.name === from);
    if (col) col.name = renameCol[2].replace(/"/g, '').toLowerCase();
    return;
  }
  for (const action of splitTopLevel(body)) {
    const add =
      /^add\s+column\s+(?:if\s+not\s+exists\s+)?([\s\S]+)$/i.exec(action) ??
      /^add\s+(?!constraint|primary|unique|check|foreign|exclude)(?:if\s+not\s+exists\s+)?([\s\S]+)$/i.exec(
        action
      );
    if (add) {
      const col = parseColumn(add[1].trim());
      if (col && !table.columns.some((c) => c.name === col.name)) {
        table.columns.push(col);
        nameInlineFk(table, col);
      }
      continue;
    }
    const dropped = new RegExp(
      String.raw`^drop\s+constraint\s+(?:if\s+exists\s+)?(${IDENT})`,
      'i'
    ).exec(action);
    if (dropped) {
      dropFk(table, dropped[1]);
      continue;
    }
    const drop = new RegExp(
      String.raw`^drop\s+(?:column\s+)?(?:if\s+exists\s+)?(${IDENT})`,
      'i'
    ).exec(action);
    if (drop && !/^drop\s+(constraint|default|not)\b/i.test(action)) {
      const name = drop[1].replace(/"/g, '').toLowerCase();
      table.columns = table.columns.filter((c) => c.name !== name);
      continue;
    }
    const alterType = new RegExp(
      String.raw`^alter\s+(?:column\s+)?(${IDENT})\s+(?:set\s+data\s+)?type\s+([^,]+?)(?:\s+using\b[\s\S]*)?$`,
      'i'
    ).exec(action);
    if (alterType) {
      const name = alterType[1].replace(/"/g, '').toLowerCase();
      const col = table.columns.find((c) => c.name === name);
      if (col) col.type = alterType[2].trim().toLowerCase();
      continue;
    }
    if (/^add\s+(constraint\s+\S+\s+)?foreign\s+key/i.test(action)) {
      applyTableFk(table, action);
    }
  }
}
