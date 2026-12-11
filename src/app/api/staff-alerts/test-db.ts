// Test-only: an in-memory stand-in for a Supabase client, enough of
// PostgREST's builder for the staff-alerts routes. Filters are applied
// to the rows, so a route that forgets one reads or writes rows of
// another workspace or person. RLS is not modelled.

type Row = Record<string, unknown>;

export interface FakeDb {
  tables: Record<string, Row[]>;
  /** `table:op` → the error that operation answers with. */
  errors?: Record<string, unknown>;
  /** Function name → its answer. */
  rpc?: Record<string, (args: Row) => { data?: unknown; error?: unknown }>;
  /** Every `rpc()` call, in order. */
  rpcCalls: [name: string, args: Row][];
  /** Every write, `table:op` + the values. */
  writes: [what: string, values: unknown][];
}

let seq = 0;

class FakeQuery {
  private preds: ((r: Row) => boolean)[] = [];
  private op: 'select' | 'update' | 'insert' | 'delete' = 'select';
  private values: Row = {};
  private sort: [string, boolean] | null = null;
  private max: number | null = null;
  private counting = false;

  constructor(
    private db: FakeDb,
    private table: string
  ) {}

  select(...args: [cols?: string, opts?: { count?: string; head?: boolean }]) {
    const opts = args[1];
    if (opts?.count) this.counting = true;
    return this;
  }
  eq(col: string, v: unknown) {
    this.preds.push((r) => r[col] === v);
    return this;
  }
  in(col: string, vs: unknown[]) {
    this.preds.push((r) => vs.includes(r[col]));
    return this;
  }
  gte(col: string, v: string) {
    this.preds.push(
      (r) => r[col] != null && Date.parse(String(r[col])) >= Date.parse(v)
    );
    return this;
  }
  order(col: string, opts?: { ascending?: boolean }) {
    this.sort = [col, opts?.ascending !== false];
    return this;
  }
  limit(n: number) {
    this.max = n;
    return this;
  }
  insert(v: Row) {
    this.op = 'insert';
    this.values = v;
    return this;
  }
  update(v: Row) {
    this.op = 'update';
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
  then<T>(
    ok: (v: { data: Row[] | null; error: unknown; count?: number }) => T
  ) {
    return Promise.resolve(this.run()).then(ok);
  }

  private run(): { data: Row[] | null; error: unknown; count?: number } {
    const error = this.db.errors?.[`${this.table}:${this.op}`];
    if (error) return { data: null, error };
    const rows = (this.db.tables[this.table] ??= []);
    if (this.op === 'insert') {
      this.db.writes.push([`${this.table}:insert`, this.values]);
      const row = { id: `${this.table}-${++seq}`, ...this.values };
      rows.push(row);
      return { data: [row], error: null };
    }
    const hit = rows.filter((r) => this.preds.every((p) => p(r)));
    if (this.op === 'update') {
      this.db.writes.push([`${this.table}:update`, this.values]);
      for (const r of hit) Object.assign(r, this.values);
      return { data: hit, error: null };
    }
    if (this.op === 'delete') {
      this.db.writes.push([`${this.table}:delete`, null]);
      this.db.tables[this.table] = rows.filter((r) => !hit.includes(r));
      return { data: hit, error: null };
    }
    let out = [...hit];
    if (this.sort) {
      const [col, asc] = this.sort;
      out.sort((a, b) =>
        String(a[col]) < String(b[col])
          ? asc
            ? -1
            : 1
          : String(a[col]) > String(b[col])
            ? asc
              ? 1
              : -1
            : 0
      );
    }
    if (this.max !== null) out = out.slice(0, this.max);
    if (this.counting) return { data: null, error: null, count: out.length };
    return { data: out, error: null };
  }
}

export function fakeDb(init: Partial<FakeDb> = {}): FakeDb {
  return { tables: {}, rpcCalls: [], writes: [], ...init };
}

export function fakeClient(db: FakeDb) {
  return {
    from: (table: string) => new FakeQuery(db, table),
    rpc: async (name: string, args: Row) => {
      db.rpcCalls.push([name, args]);
      const fn = db.rpc?.[name];
      if (!fn) return { data: null, error: { code: 'PGRST202' } };
      const r = fn(args);
      return { data: r.data ?? null, error: r.error ?? null };
    },
  };
}
