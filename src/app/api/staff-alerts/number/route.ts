import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import type {
  AutomationNumberInfo,
  AutomationNumberResponse,
} from '@/lib/staff-alerts/types';
import { normalizeChannelNote } from '@/lib/whatsapp/channel-management';
import { openwaAdminApiKey } from '@/lib/whatsapp/openwa-api';
import { connectOpenWANumber } from '@/lib/whatsapp/openwa-number';
import { personalNumbersAdmin } from '@/lib/whatsapp/personal-numbers';

/**
 * /api/staff-alerts/number — the one number only the automatic messages
 * to staff go out from (migration 443), linked through OpenWA.
 *
 *   GET   — `{ configured, number }`: whether this server has OpenWA at
 *           all (OPENWA_API_KEY), and the workspace's number or null.
 *   POST  — connect it (`{ label? }` → `{ configId }`); the QR then comes
 *           from `[configId]/status`, as for a personal number.
 *   PATCH — `{ fallback?, note? }`: whether another company number may send
 *           while this one cannot, and the admins' note on it (465; null
 *           takes it off). Answers as GET.
 *
 * Owners and admins only. No session can read the row, admins included,
 * so every read and write is on the service role, and only for the
 * caller's active workspace.
 */
const COLUMNS =
  'id, label, status, waba_id, connected_at, automation_fallback, note';

/** One per workspace. The scan dialog shows `error` as it is. */
const ONE_PER_WORKSPACE = {
  error:
    'This workspace already has a number for automatic messages. Reload the page to see it.',
  code: 'already_connected',
};

interface NumberRow {
  id: string;
  label: string | null;
  status: string | null;
  waba_id: string | null;
  connected_at: string | null;
  automation_fallback: boolean | null;
  note: string | null;
}

function answer(row: NumberRow | null): NextResponse {
  const number: AutomationNumberInfo | null = row && {
    id: row.id,
    label: row.label?.trim() || null,
    phone: (row.waba_id ?? '').replace(/\D/g, '') || null,
    status: row.status === 'connected' ? 'connected' : 'disconnected',
    linked: row.connected_at !== null,
    fallback: row.automation_fallback === true,
    note: row.note ?? null,
  };
  const body: AutomationNumberResponse = {
    configured: Boolean(openwaAdminApiKey()),
    number,
  };
  return NextResponse.json(body);
}

function failed(what: string, code: string | undefined, error: string) {
  console.error(`[staff-alerts/number] ${what} failed:`, code);
  return NextResponse.json({ error }, { status: 500 });
}

async function readBody(request: Request): Promise<Record<string, unknown>> {
  const body: unknown = await request.json().catch(() => null);
  return body && typeof body === 'object'
    ? (body as Record<string, unknown>)
    : {};
}

export async function GET() {
  try {
    const { accountId } = await requireRole('admin');
    const { data, error } = await personalNumbersAdmin()
      .from('whatsapp_config')
      .select(COLUMNS)
      .eq('account_id', accountId)
      .eq('automation_only', true)
      .maybeSingle();
    if (error) {
      return failed(
        'load',
        error.code,
        'Failed to load the number for automatic messages'
      );
    }
    return answer(data as NumberRow | null);
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function POST(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const db = personalNumbersAdmin();
    const { data: existing, error } = await db
      .from('whatsapp_config')
      .select('id')
      .eq('account_id', accountId)
      .eq('automation_only', true)
      .maybeSingle();
    if (error) {
      return failed(
        'lookup',
        error.code,
        'Failed to load the number for automatic messages'
      );
    }
    if (existing) {
      return NextResponse.json(ONE_PER_WORKSPACE, { status: 409 });
    }

    const { label } = await readBody(request);
    const res = await connectOpenWANumber({
      db,
      accountId,
      userId,
      label: typeof label === 'string' ? label.trim().slice(0, 80) : '',
      personal: false,
      automation: true,
    });
    if (res.status !== 409) return res;
    // Two admins at once: the index kept the other one.
    const { leftover } = (await res.json()) as { leftover?: true };
    return NextResponse.json(
      { ...ONE_PER_WORKSPACE, leftover },
      { status: 409 }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PATCH(request: Request) {
  try {
    const { accountId } = await requireRole('admin');
    const body = await readBody(request);
    const change: { automation_fallback?: boolean; note?: string | null } = {};
    if ('note' in body) {
      const result = normalizeChannelNote(body.note);
      if (!result.ok) {
        return NextResponse.json({ error: result.error }, { status: 400 });
      }
      change.note = result.note;
    }
    // A request that changes nothing is refused as well.
    if ('fallback' in body || !('note' in body)) {
      if (typeof body.fallback !== 'boolean') {
        return NextResponse.json(
          { error: 'fallback must be true or false' },
          { status: 400 }
        );
      }
      change.automation_fallback = body.fallback;
    }
    const { data, error } = await personalNumbersAdmin()
      .from('whatsapp_config')
      .update({
        ...change,
        updated_at: new Date().toISOString(),
      })
      .eq('account_id', accountId)
      .eq('automation_only', true)
      .select(COLUMNS)
      .maybeSingle();
    if (error) {
      return failed('update', error.code, 'Failed to save the choice');
    }
    if (!data) {
      return NextResponse.json({ error: 'Number not found' }, { status: 404 });
    }
    return answer(data as NumberRow);
  } catch (err) {
    return toErrorResponse(err);
  }
}
