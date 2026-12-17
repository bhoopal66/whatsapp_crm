// Test-only: an in-memory stand-in for the caller's Supabase client,
// enough of PostgREST's builder for the calendar routes. Filters are
// applied to the rows, so a route that forgets one reads (or writes)
// rows it should not. RLS is not modelled by default: the fake sees
// everything, as an owner or admin does; `rls` narrows what a write may
// touch, as a refusing UPDATE/DELETE policy does (0 rows, no error). `or()` is recorded but not applied (the
// routes use it only to narrow a range buildFeed re-checks).

type Row = Record<string, unknown>;

export interface FakeDb {
  tables: Record<string, Row[]>;
  /** `table:op` → the error that operation answers with. */
  errors?: Record<string, unknown>;
  /** `table:update` / `table:delete` → the rows that write may touch. */
  rls?: Record<string, (row: Row) => boolean>;
  /** `table:op` → runs after that operation (a concurrent writer). */
  after?: Record<string, () => void>;
  /** Function name → its scripted answer; an unscripted call errors. */
  rpc?: Record<string, (args: Row) => { data?: unknown; error?: unknown }>;
  /** visible_people_ids() (449): whom the caller sees. */
  visible?: string[];
  /** Every other `rpc()` call, in order (filled by the fake). */
  rpcCalls?: [name: string, args: Row][];
  /** `table:in` → the length of every `.in()` list on that table. */
  inSizes?: Record<string, number[]>;
  /** PostgREST's `max-rows`: no read answers more rows than this. */
  maxRows?: number;
  /** Every `.or()` filter, `table` + the filter text (filled by the fake). */
  orCalls?: [table: string, filter: string][];
}

const JOIN: Record<string, [fk: string, pk: string]> = {
  calendar_events: ['event_id', 'id'],
  meetings: ['meeting_id', 'id'],
};

function get(row: Row, col: string): unknown {
  const [a, b] = col.split('.');
  return b === undefined ? row[a] : (row[a] as Row | undefined)?.[b];
}

let seq = 0;

class FakeQuery {
  private preds: ((r: Row) => boolean)[] = [];
  private embed: string | null = null;
  private op: 'select' | 'update' | 'insert' | 'delete' = 'select';
  private values: Row | Row[] = {};
  private returning = false;
  private sorts: string[] = [];
  private window: [from: number, to: number] | null = null;

  constructor(
    private db: FakeDb,
    private table: string
  ) {}

  select(cols = '*') {
    if (this.op !== 'select') this.returning = true;
    const m = /(\w+)!inner\(/.exec(cols);
    if (m) this.embed = m[1];
    return this;
  }
  private where(col: string, test: (v: unknown) => boolean) {
    this.preds.push((r) => test(get(r, col)));
    return this;
  }
  eq(col: string, v: unknown) {
    return this.where(col, (x) => x === v);
  }
  in(col: string, vs: unknown[]) {
    ((this.db.inSizes ??= {})[`${this.table}:in`] ??= []).push(vs.length);
    return this.where(col, (x) => vs.includes(x));
  }
  not(col: string, _op: 'is', v: null) {
    return this.where(col, (x) => x !== v && x !== undefined);
  }
  lt(col: string, v: string) {
    return this.where(
      col,
      (x) => x != null && Date.parse(String(x)) < Date.parse(v)
    );
  }
  gt(col: string, v: string) {
    return this.where(
      col,
      (x) => x != null && Date.parse(String(x)) > Date.parse(v)
    );
  }
  gte(col: string, v: string) {
    return this.where(
      col,
      (x) => x != null && Date.parse(String(x)) >= Date.parse(v)
    );
  }
  or(filter?: string, opts?: { referencedTable?: string }) {
    (this.db.orCalls ??= []).push([
      opts?.referencedTable ?? this.table,
      String(filter),
    ]);
    return this;
  }
  order(col: string) {
    this.sorts.push(col);
    return this;
  }
  range(from: number, to: number) {
    this.window = [from, to];
    return this;
  }
  update(v: Row) {
    this.op = 'update';
    this.values = v;
    return this;
  }
  insert(v: Row | Row[]) {
    this.op = 'insert';
    this.values = v;
    return this;
  }
  delete() {
    this.op = 'delete';
    return this;
  }
  async single() {
    const r = this.run();
    return { data: r.data?.[0] ?? null, error: r.error };
  }
  maybeSingle() {
    return this.single();
  }
  then<T>(ok: (v: { data: Row[] | null; error: unknown }) => T) {
    return Promise.resolve(this.run()).then(ok);
  }

  private run(): { data: Row[] | null; error: unknown } {
    const out = this.exec();
    this.db.after?.[`${this.table}:${this.op}`]?.();
    return out;
  }

  private exec(): { data: Row[] | null; error: unknown } {
    const error = this.db.errors?.[`${this.table}:${this.op}`];
    if (error) return { data: null, error };
    const rows = (this.db.tables[this.table] ??= []);
    if (this.op === 'insert') {
      const added = (
        Array.isArray(this.values) ? this.values : [this.values]
      ).map((v) => ({ id: `${this.table}-${++seq}`, ...v }));
      rows.push(...added);
      return { data: this.returning ? added : null, error: null };
    }
    const allowed = this.db.rls?.[`${this.table}:${this.op}`] ?? (() => true);
    const match = (r: Row) =>
      this.preds.every((p) => p(r)) && (this.op === 'select' || allowed(r));
    if (this.op === 'delete') {
      const gone = rows.filter(match);
      this.db.tables[this.table] = rows.filter((r) => !match(r));
      return { data: this.returning ? gone : null, error: null };
    }
    if (this.op === 'update') {
      const hit = rows.filter(match);
      for (const r of hit) Object.assign(r, this.values);
      return { data: this.returning ? hit : null, error: null };
    }
    let view = rows;
    if (this.embed) {
      const [fk, pk] = JOIN[this.embed];
      const parents = this.db.tables[this.embed] ?? [];
      view = rows
        .map((r) => ({
          ...r,
          [this.embed!]: parents.find((p) => p[pk] === r[fk]),
        }))
        .filter((r) => r[this.embed!]);
    }
    let out = view.filter(match);
    for (const col of [...this.sorts].reverse()) {
      out = [...out].sort((a, b) =>
        String(get(a, col)).localeCompare(String(get(b, col)))
      );
    }
    if (this.window) out = out.slice(this.window[0], this.window[1] + 1);
    if (this.db.maxRows) out = out.slice(0, this.db.maxRows);
    return { data: out, error: null };
  }
}

export function fakeSupabase(db: FakeDb) {
  return {
    from: (table: string) => new FakeQuery(db, table),
    async rpc(name: string, args: Row) {
      if (name === 'visible_people_ids' && db.visible)
        return { data: db.visible, error: null };
      (db.rpcCalls ??= []).push([name, args]);
      const handler = db.rpc?.[name];
      if (!handler) {
        return { data: null, error: { code: 'PGRST202', message: name } };
      }
      const { data = null, error = null } = handler(args);
      return { data, error };
    },
  };
}
