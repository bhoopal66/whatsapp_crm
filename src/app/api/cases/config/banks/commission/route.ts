// ============================================================
// /api/cases/config/banks/commission — Settings -> Cases: Taamul's
// commission rate per bank (migration 411), a % of the financing
// amount. Commercially sensitive, so owner / admin for READ as well as
// write (411's RLS says the same). GET -> `{ rates }`, every bank of
// the active account with `{ code, ratePercent }` (text, null when
// unset). PUT `{ code, ratePercent }` sets the rate; null removes it.
// Without 411 both answer 503.
// ============================================================

import { NextResponse } from 'next/server';

import { assertSalesAccess, requireRole } from '@/lib/auth/account';
import {
  NOT_MIGRATED,
  isMissingTable,
  parseCommissionRate,
  rateText,
} from '@/lib/cases/commission';
import {
  configErrorResponse,
  readRows,
  requireBank,
  requiredBankCode,
} from '@/lib/cases/config-http';
import { badRequest, readObject } from '@/lib/cases/http';
import { CaseStoreError } from '@/lib/cases/store';

const TABLE = 'case_bank_commission';

const notMigrated = () =>
  NextResponse.json({ error: NOT_MIGRATED }, { status: 503 });

export async function GET() {
  try {
    const ctx = assertSalesAccess(await requireRole('admin'));
    const [banks, stored] = await Promise.all([
      readRows(
        ctx.supabase
          .from('case_banks')
          .select('code, name')
          .eq('account_id', ctx.accountId)
          .order('name')
          .order('code'),
        'case_banks'
      ),
      ctx.supabase
        .from(TABLE)
        .select('bank_code, rate_percent')
        .eq('account_id', ctx.accountId),
    ]);
    if (stored.error) {
      if (isMissingTable(stored.error)) return notMigrated();
      throw new CaseStoreError(TABLE, stored.error.code ?? null);
    }
    const rows = Array.isArray(stored.data)
      ? (stored.data as Record<string, unknown>[])
      : [];
    const byCode = new Map(
      rows.map((r) => [String(r.bank_code), rateText(r.rate_percent)])
    );
    return NextResponse.json({
      rates: banks.map((b) => ({
        code: String(b.code),
        ratePercent: byCode.get(String(b.code)) ?? null,
      })),
    });
  } catch (err) {
    return configErrorResponse(err, 'config banks commission GET');
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = assertSalesAccess(await requireRole('admin'));
    const body = await readObject(request);
    const code = requiredBankCode(body.code);
    const parsed = parseCommissionRate(body.ratePercent);
    if (!parsed.ok) throw badRequest(parsed.error);
    await requireBank(ctx.supabase, ctx.accountId, code);

    const { error } =
      parsed.rate === null
        ? await ctx.supabase
            .from(TABLE)
            .delete()
            .eq('account_id', ctx.accountId)
            .eq('bank_code', code)
        : await ctx.supabase.from(TABLE).upsert(
            {
              account_id: ctx.accountId,
              bank_code: code,
              rate_percent: parsed.rate,
            },
            { onConflict: 'account_id,bank_code' }
          );
    if (error) {
      if (isMissingTable(error)) return notMigrated();
      throw new CaseStoreError(TABLE, error.code ?? null);
    }
    return NextResponse.json({
      rate: {
        code,
        ratePercent: parsed.rate === null ? null : String(parsed.rate),
      },
    });
  } catch (err) {
    return configErrorResponse(err, 'config banks commission PUT');
  }
}
