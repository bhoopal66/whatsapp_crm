// Test-only fakes for the staff assistant's customer note (not imported by
// app code): the person's own client as far as a note needs it, and the
// pending actions of migration 120, so a note can be held, confirmed and
// saved in a test the way the database does it.
import type { SupabaseClient } from '@supabase/supabase-js';

import { ACCOUNT, FakeDb } from '@/lib/assist/test-fakes';

export const CONTACT = '44444444-4444-4444-8444-444444444444';
export const NOTE_ID = '55555555-5555-4555-8555-555555555555';
export const OTHER = '99999999-9999-4999-8999-999999999999';

type Row = Record<string, unknown>;

export const ASHA: Row = {
  id: CONTACT,
  account_id: ACCOUNT,
  name: 'Asha Rao',
  phone: '+971 50 123 4567',
};

/** The person's RLS client: one customer (or none) and their notes. */
export function personDb(contact: Row | null = ASHA) {
  const db = {
    /** Null: a customer row-level security does not show them. */
    contact,
    insertError: null as { code: string } | null,
    /** Every row the person's client was asked to insert. */
    inserts: [] as { table: string; row: Row }[],
    from(table: string) {
      const q = {
        id: undefined as unknown,
        select: () => q,
        eq: (col: string, v: unknown) => {
          if (col === 'id') q.id = v;
          return q;
        },
        maybeSingle: async () => ({
          data:
            table === 'contacts' && db.contact?.id === q.id ? db.contact : null,
          error: null,
        }),
        insert: (row: Row) => {
          db.inserts.push({ table, row });
          return q;
        },
        single: async () =>
          db.insertError
            ? { data: null, error: db.insertError }
            : { data: { id: NOTE_ID }, error: null },
      };
      return q;
    },
  };
  return Object.assign(db, { client: db as unknown as SupabaseClient });
}

interface Held {
  id: string;
  user_id: string;
  account_id: string;
  tool: string;
  args: unknown;
  action_hash: string;
  status: string;
  nonce: string;
  expires_at: string;
}

/** The service role: `assist_pending_*` with the checks of 120's SQL. */
export class PendingDb extends FakeDb {
  readonly held: Held[] = [];

  readonly client = this as unknown as SupabaseClient;

  /** The row, if it is this person's and has not expired. */
  private mine(args: Row, status: string): Held | undefined {
    return this.held.find(
      (h) =>
        h.id === args.p_id &&
        h.user_id === args.p_user &&
        h.account_id === args.p_account &&
        h.status === status &&
        Date.parse(h.expires_at) > Date.now()
    );
  }

  override async rpc(fn: string, args: Row) {
    this.calls.push({ fn, args });
    const ok = (data: NonNullable<unknown>) => ({ data, error: null });
    switch (fn) {
      case 'assist_rate_take':
        return ok([{ allowed: true }]);
      case 'assist_pending_request': {
        const n = this.held.length + 1;
        const row: Held = {
          id: `77777777-7777-4777-8777-${String(n).padStart(12, '0')}`,
          user_id: String(args.p_user),
          account_id: String(args.p_account),
          tool: String(args.p_tool),
          args: args.p_args,
          action_hash: String(args.p_action_hash),
          status: 'pending',
          nonce: String(n).padStart(20, 'a'),
          expires_at: new Date(Date.now() + 300_000).toISOString(),
        };
        this.held.push(row);
        return ok([{ id: row.id, nonce: row.nonce }]);
      }
      case 'assist_pending_confirm': {
        const row = this.mine(args, 'pending');
        if (!row || row.nonce !== args.p_nonce) return ok(false);
        row.status = String(args.p_decision);
        return ok(true);
      }
      case 'assist_pending_consume': {
        const row = this.mine(args, 'confirmed');
        if (!row || row.action_hash !== args.p_action_hash) return ok(false);
        row.status = 'consumed';
        return ok(true);
      }
      case 'assist_pending_cancel': {
        const row = this.held.find((h) => h.id === args.p_id);
        if (row?.status !== 'pending') return ok(false);
        row.status = 'denied';
        return ok(true);
      }
      case 'assist_pending_expire':
        return ok(0);
      default:
        throw new Error(`unscripted rpc ${fn}`);
    }
  }

  override from(table: string) {
    const base = super.from(table);
    if (table !== 'assist_pending_actions') return base;
    let id: unknown;
    const q = {
      ...base,
      select: () => q,
      eq: (...a: unknown[]) => {
        if (a[0] === 'id') id = a[1];
        return q;
      },
      maybeSingle: async () => ({
        data: (this.held.find((h) => h.id === id) ?? null) as Row | null,
        error: null,
      }),
    };
    return q as unknown as typeof base;
  }
}
