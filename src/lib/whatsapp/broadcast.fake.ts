// A stateful stand-in for PostgREST, for the campaign delivery tests.
// It keeps the one behaviour hand-written fakes leave out: a response
// carries at most 1,000 rows.

import type { SupabaseClient } from '@supabase/supabase-js';

import { SEND_UNCONFIRMED_REASON } from '@/lib/broadcasts/unconfirmed-send';

export type Row = Record<string, unknown>;

const MAX_ROWS = 1000;

/** Split on the commas outside parentheses and quotes. */
function splitTerms(expr: string): string[] {
  return expr.match(/(?:"[^"]*"|\((?:"[^"]*"|[^()"])*\)|[^,"()])+/g) ?? [];
}

/** One `col.op.value` or `and(...)` term of an `or=` filter. */
function orTerm(term: string): (r: Row) => boolean {
  const and = /^and\((.*)\)$/.exec(term);
  if (and) {
    const all = splitTerms(and[1]).map(orTerm);
    return (r) => all.every((t) => t(r));
  }
  const [, col, op, value] =
    /^(\w+)\.(is|lt|lte|gte|not\.in)\.(.*)$/.exec(term) ?? [];
  if (op === 'lte') return (r) => r[col] != null && String(r[col]) <= value;
  if (op === 'gte') return (r) => r[col] != null && String(r[col]) >= value;
  if (op === 'is') return (r) => (r[col] ?? null) === null;
  if (op === 'lt') return (r) => r[col] != null && String(r[col]) < value;
  if (op === 'not.in') {
    const listed = [...value.matchAll(/"([^"]*)"/g)].map((m) => m[1]);
    return (r) => r[col] != null && !listed.includes(String(r[col]));
  }
  throw new Error(`fake: unsupported or term ${term}`);
}

export interface FakeOptions {
  /** Return a message to fail this request. */
  fail?: (q: { table: string; patch: Row | null }) => string | null;
  /** Return an error to refuse this insert. */
  refuseInsert?: (
    table: string,
    rows: Row[]
  ) => { code: string; message: string } | null;
  /** Called with every update that matched rows. */
  onUpdate?: (table: string, patch: Row, rows: Row[]) => void;
  /**
   * Answer a database function. Without it nobody is busy
   * (`broadcast_busy_contacts`, migration 408, which every campaign asks
   * unless the rule is switched off) and any other function fails loudly.
   */
  rpc?: (name: string, args: Row) => { data: unknown; error: RpcError | null };
}

type RpcError = { message: string; code?: string };

function defaultRpc(name: string): { data: unknown; error: RpcError | null } {
  if (name === 'broadcast_busy_contacts') return { data: [], error: null };
  return { data: null, error: { message: `fake: no answer for rpc ${name}` } };
}

export function fakeDb(
  tables: Record<string, Row[]>,
  opts: FakeOptions = {}
): SupabaseClient {
  return {
    rpc: async (name: string, args: Row = {}) =>
      opts.rpc ? opts.rpc(name, args) : defaultRpc(name),
    from(table: string) {
      const filters: ((r: Row) => boolean)[] = [];
      const orders: { col: string; down: boolean }[] = [];
      let patch: Row | null = null;
      let inserted: Row[] | null = null;
      let start = 0;
      let limit = MAX_ROWS;
      let head = false;
      let memo: { data: Row[] | null; count: number | null; error: unknown };

      const run = () => {
        if (memo) return memo;
        const message = opts.fail?.({ table, patch }) ?? null;
        if (message) {
          return (memo = { data: null, count: null, error: { message } });
        }
        if (inserted) {
          const error = opts.refuseInsert?.(table, inserted) ?? null;
          if (!error) (tables[table] ??= []).push(...inserted);
          return (memo = {
            data: error ? null : inserted,
            count: null,
            error,
          });
        }
        let rows = (tables[table] ?? []).filter((r) =>
          filters.every((f) => f(r))
        );
        // broadcast_recipients_stopped_guard (migration 301).
        if (patch?.error_message === SEND_UNCONFIRMED_REASON && !patch.status) {
          rows = rows.filter((r) =>
            (tables.broadcasts ?? []).every(
              (b) =>
                b.id !== r.broadcast_id ||
                b.status === undefined ||
                b.status === 'sending'
            )
          );
        }
        if (patch) {
          for (const r of rows) Object.assign(r, patch);
          if (rows.length) opts.onUpdate?.(table, patch, rows);
        }
        for (const { col, down } of [...orders].reverse()) {
          rows = [...rows].sort((a, b) => {
            const x = String(a[col] ?? '');
            const y = String(b[col] ?? '');
            return (x < y ? -1 : x > y ? 1 : 0) * (down ? -1 : 1);
          });
        }
        const page = rows.slice(start, start + Math.min(limit, MAX_ROWS));
        return (memo = {
          data: head ? null : page.map((r) => ({ ...r })),
          count: rows.length,
          error: null,
        });
      };

      const where = (f: (r: Row) => boolean) => {
        filters.push(f);
        return b;
      };
      const b = {
        select: (_cols?: string, o?: { head?: boolean }) => {
          head = o?.head ?? false;
          return b;
        },
        update: (p: Row) => {
          patch = p;
          return b;
        },
        insert: (p: Row | Row[]) => {
          inserted = [p].flat().map((r, i) => ({ id: `new-${i}`, ...r }));
          return b;
        },
        eq: (c: string, v: unknown) => where((r) => r[c] === v),
        is: (c: string, v: null) => where((r) => (r[c] ?? null) === v),
        neq: (c: string, v: unknown) =>
          where((r) => r[c] != null && r[c] !== v),
        in: (c: string, v: unknown[]) => {
          // `table.col` filters on an embedded row.
          const [col, nested] = c.split('.');
          return where((r) =>
            v.includes(nested ? (r[col] as Row | null)?.[nested] : r[col])
          );
        },
        lte: (c: string, v: string) =>
          where((r) => r[c] != null && String(r[c]) <= v),
        gte: (c: string, v: string) =>
          where((r) => r[c] != null && String(r[c]) >= v),
        not: (c: string, op: string, v: unknown) => {
          if (op !== 'is' || v !== null) throw new Error(`fake: not.${op}`);
          return where((r) => (r[c] ?? null) !== null);
        },
        or: (expr: string) => {
          const terms = splitTerms(expr).map(orTerm);
          return where((r) => terms.some((t) => t(r)));
        },
        order: (col: string, o?: { ascending?: boolean }) => {
          orders.push({ col, down: o?.ascending === false });
          return b;
        },
        limit: (n: number) => {
          limit = n;
          return b;
        },
        range: (from: number, to: number) => {
          start = from;
          limit = to - from + 1;
          return b;
        },
        single: async () => {
          const res = run();
          return { data: res.data?.[0] ?? null, error: res.error };
        },
        maybeSingle: async () => {
          const res = run();
          return { data: res.data?.[0] ?? null, error: res.error };
        },
        then: (
          ok: (r: ReturnType<typeof run>) => unknown,
          bad?: (e: unknown) => unknown
        ) => Promise.resolve(run()).then(ok, bad),
      };
      return b;
    },
  } as unknown as SupabaseClient;
}
