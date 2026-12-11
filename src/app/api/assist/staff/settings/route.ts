// ============================================================
// /api/assist/staff/settings — the workspace's staff-assistant switch
// (migration 420), separate from the inbox Assistant's (343).
//
// GET (any member) → { enabled, canUse, canToggle }: canUse is agent and
// up outside a restricted sales department (the rule
// `assertSalesAccess` applies), canToggle is owner / admin.
// PUT { enabled: boolean } (owner / admin) → { enabled }. The SQL
// function checks admin+ of the ACTIVE account again.
// ============================================================

import { NextResponse } from 'next/server';

import { getCurrentAccount, toErrorResponse } from '@/lib/auth/account';
import { canUseChatAssistant } from '@/lib/auth/roles';
import { canToggleChatAssist } from '@/lib/chat-assist/gate';
import {
  readStaffAssistEnabled,
  setStaffAssistEnabled,
} from '@/lib/staff-assist/settings';

export async function GET() {
  try {
    const { supabase, accountId, role, salesRestricted } =
      await getCurrentAccount();
    return NextResponse.json({
      enabled: await readStaffAssistEnabled(supabase, accountId),
      canUse: canUseChatAssistant(role) && !salesRestricted,
      canToggle: canToggleChatAssist(role),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    const { supabase, role } = await getCurrentAccount();
    if (!canToggleChatAssist(role))
      return NextResponse.json(
        { error: 'Only a superadmin or admin can change this.' },
        { status: 403 }
      );
    const body = (await request.json().catch(() => null)) as {
      enabled?: unknown;
    } | null;
    if (typeof body?.enabled !== 'boolean')
      return NextResponse.json(
        { error: 'enabled must be true or false' },
        { status: 400 }
      );
    const res = await setStaffAssistEnabled(supabase, body.enabled);
    if (!res.ok)
      return NextResponse.json(
        {
          error:
            res.reason === 'forbidden'
              ? 'Only a superadmin or admin can change this.'
              : 'Failed to save the setting',
        },
        { status: res.reason === 'forbidden' ? 403 : 500 }
      );
    return NextResponse.json({ enabled: res.enabled });
  } catch (err) {
    return toErrorResponse(err);
  }
}
