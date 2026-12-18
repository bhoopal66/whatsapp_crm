import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { wallDateKey } from '@/lib/calendar/fc-timezone';
import { buildBrief, storeBrief } from '@/lib/morning-brief/build';
import { morningBriefEnabled } from '@/lib/morning-brief/settings';
import {
  checkRateLimit,
  rateLimitResponse,
  RATE_LIMITS,
} from '@/lib/rate-limit';
import { staffAlertTimeZone } from '@/lib/staff-alerts/zone';

/**
 * GET /api/morning-brief  (viewer+, never a bank guest)
 *
 * Whether the morning brief is on in the caller's active workspace:
 * { enabled }. The screens show "Make my brief now" only then.
 */
export async function GET() {
  try {
    const { accountId } = await requireRole('viewer');
    const enabled = await morningBriefEnabled(supabaseAdmin(), accountId);
    return NextResponse.json({ enabled });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/**
 * POST /api/morning-brief  (viewer+, never a bank guest)
 *
 * "Make my brief now": builds the caller's own morning brief for today
 * (453) and keeps it, as the 9:00 run does, without the WhatsApp message.
 * A rebuild keeps the answers the person gave to its items. The service
 * role reads only what is the caller's (lib/morning-brief/build.ts).
 * Answers { id }; the page then reads the brief under RLS. While the
 * brief is off in the workspace, 409 before any work: a brief costs AI
 * calls and voice-note transcriptions.
 */
export async function POST() {
  try {
    const { accountId, userId } = await requireRole('viewer');
    const admin = supabaseAdmin();
    if (!(await morningBriefEnabled(admin, accountId)))
      return NextResponse.json(
        { error: 'The morning brief is off in this workspace' },
        { status: 409 }
      );
    const limit = checkRateLimit(
      `morning-brief:${userId}`,
      RATE_LIMITS.morningBriefBuild
    );
    if (!limit.success) return rateLimitResponse(limit);

    const now = new Date();
    const zone = await staffAlertTimeZone(admin, accountId);
    const localDate = wallDateKey(zone, now.getTime());
    const brief = await buildBrief(admin, {
      accountId,
      userId,
      localDate,
      zone,
      now,
    });
    const id = await storeBrief(admin, { accountId, userId, localDate }, brief);
    return NextResponse.json({ id });
  } catch (err) {
    return toErrorResponse(err);
  }
}
