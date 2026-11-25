import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

vi.mock('@/lib/whatsapp/encryption', () => ({ decrypt: (v: string) => v }));

import {
  findConfigBySecret,
  resetWebhookSecretIndexes,
  webhookSecretsChanged,
} from './webhook-secret-lookup';

type Row = { id: string; verify_token: string };
let rows: Row[];
let pages: number;
/** Page reads that answer before every later one fails. */
let answering: number;

const key = (i: number) => String(i).padStart(6, '0');
/** A PostgREST that never returns more than 50 rows. */
const db = () => {
  let list: Row[] = [];
  let cap = 50;
  const b: Record<string, unknown> = {
    from: () => ((list = [...rows]), b),
    select: () => b,
    eq: (col: string, v: string) => {
      if (col === 'id') list = list.filter((r) => r.id === v);
      return b;
    },
    filter: (_: string, op: string) => {
      // Postgres evaluates the pattern; in JS it would backtrack.
      expect(op).toBe('match');
      list = list.filter((r) => r.verify_token.length <= 1020);
      return b;
    },
    gt: (_: string, v: string) => ((list = list.filter((r) => r.id > v)), b),
    order: () => ((list = list.sort((x, y) => (x.id < y.id ? -1 : 1))), b),
    limit: (n: number) => ((cap = Math.min(cap, n)), b),
    abortSignal: async () => {
      pages++;
      return pages > answering
        ? { data: null, error: { code: '57014' } }
        : { data: list.slice(0, cap), error: null };
    },
    maybeSingle: async () => ({ data: list[0] ?? null, error: null }),
  };
  return b as unknown as SupabaseClient;
};
const find = (secret: string) => findConfigBySecret('whapi', secret, db);

beforeEach(() => {
  resetWebhookSecretIndexes();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  pages = 0;
  answering = Infinity;
  rows = Array.from({ length: 1001 }, (_, i) => ({
    id: key(i),
    verify_token: `abc:${key(i)}`,
  }));
});

describe('findConfigBySecret, S02-04-1', () => {
  it('finds a row far past one page, and skips an oversized token', async () => {
    rows.push({ id: '000000a', verify_token: 'a'.repeat(5000) });
    expect((await find(`abc:${key(1000)}`)).row?.id).toBe(key(1000));
    expect((await find('a'.repeat(5000))).row).toBeNull();
  });

  it('a save forgets no other row, even when no read works any more', async () => {
    await find(`abc:${key(7)}`);
    answering = 0;
    rows[3] = { id: key(3), verify_token: 'abc:def' };
    webhookSecretsChanged('whapi', { id: key(3), secret: 'abc:def' });
    webhookSecretsChanged('whapi');
    expect((await find(`abc:${key(7)}`)).row?.id).toBe(key(7));
    // The new secret at once; the old one never again, and not "unknown".
    expect((await find('abc:def')).row?.id).toBe(key(3));
    expect((await find(`abc:${key(3)}`)).row).toBeNull();
    expect(await find('abc:eee')).toEqual({ failed: true, row: null });
  });

  it('keeps the pages a failed read got through', async () => {
    answering = 2;
    expect((await find(`abc:${key(60)}`)).row?.id).toBe(key(60));
    expect((await find(`abc:${key(900)}`)).failed).toBe(true);
  });

  it('a removed row never matches', async () => {
    await find(`abc:${key(7)}`);
    rows = rows.filter((r) => r.id !== key(7));
    expect(await find(`abc:${key(7)}`)).toEqual({ failed: false, row: null });
  });
});
