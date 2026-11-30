// ============================================================
// /api/submission-groups/[id]/participants — a person adds another phone
// number to the group's WhatsApp group (migration 211). Anyone who can
// open the group: an owner/admin or anyone with an open label on it.
// SQL decides (access, state, consent, a limit of 10 adds a day per
// group) and logs who added which number; this route words the answer.
// When WhatsApp declines (privacy settings), the answer carries the
// group's invite link for the person to share: nothing is sent 1:1.
// ============================================================

import { NextResponse } from 'next/server';

import {
  assertSalesAccess,
  getCurrentAccount,
  toErrorResponse,
} from '@/lib/auth/account';
import { validateContactPhone } from '@/lib/contacts/phone-validation';
import { SEND_UNCONFIRMED } from '@/lib/groups/unconfirmed-sends';
import { isUuid, ownGroup, SgHttpError } from '@/lib/submission-groups/http';
import { submissionMentionMembers } from '@/lib/submission-groups/mention-members';
import {
  submissionGroupService,
  submissionGroupStore,
  supabaseAdmin,
} from '@/lib/submission-groups/server';
import type { AddNumberRefusal } from '@/lib/submission-groups/store';
import { canManageSubmissionGroups } from '@/lib/submission-groups/views';

export const maxDuration = 60;

type Params = { params: Promise<{ id: string }> };

const REFUSALS: Record<AddNumberRefusal, { status: number; message: string }> =
  {
    not_found: { status: 404, message: 'Group not found' },
    not_active: { status: 409, message: 'This group has ended' },
    not_allowed: { status: 403, message: 'You are not on this group' },
    no_whatsapp: { status: 409, message: 'This case has no WhatsApp group' },
    no_group_yet: {
      status: 409,
      message: 'The WhatsApp group has not been created yet',
    },
    detached: {
      status: 409,
      message: 'The WhatsApp number or the contact was removed',
    },
    bad_phone: {
      status: 400,
      message: 'Enter one number with its country code, e.g. +971 50 123 4567',
    },
    own_number: {
      status: 400,
      message: "That is the group's own WhatsApp number",
    },
    opted_out: {
      status: 409,
      message: 'This number has opted out, so it was not added',
    },
    do_not_contact: {
      status: 409,
      message: 'This number is marked do not contact, so it was not added',
    },
    in_progress: {
      status: 409,
      message: 'This number is being added already; wait a moment',
    },
    too_many: {
      status: 429,
      message: '10 numbers were added to this group in the last 24 hours',
    },
    unknown: { status: 503, message: 'Could not add the number; try again' },
  };

/**
 * GET: the group's members for the composer's "@" picker, read live from
 * WhatsApp (no member list is stored), named from saved staff numbers and
 * the caller's contacts. The same people as can open the group: an
 * owner/admin or anyone with an open label; anyone else gets 404.
 */
export async function GET(_request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { id } = await params;
    const store = submissionGroupStore();
    const group = ownGroup(
      isUuid(id) ? await store.get(id) : null,
      ctx.accountId
    );
    // An ended group has no live member list to hand out, whatever access
    // row was left on it: the same refusal as no access (sending does the
    // same through can_send).
    if (group.status !== 'ACTIVE')
      throw new SgHttpError(404, 'Group not found');
    if (
      !canManageSubmissionGroups(ctx.role) &&
      !(await store.openAccessLabel(group.id, ctx.userId))
    )
      throw new SgHttpError(404, 'Group not found');

    let members;
    try {
      members = await submissionMentionMembers({
        admin: supabaseAdmin(),
        rls: ctx.supabase,
        accountId: ctx.accountId,
        group,
      });
    } catch (err) {
      console.error(
        '[submission-groups] members read failed',
        // The name only: an upstream message could echo a number.
        err instanceof Error ? err.name : 'unknown'
      );
      throw new SgHttpError(503, 'Could not load the group members');
    }
    return NextResponse.json({ members: members ?? [] });
  } catch (err) {
    if (err instanceof SgHttpError)
      return NextResponse.json(err.body, { status: err.status });
    return toErrorResponse(err);
  }
}

export async function POST(request: Request, { params }: Params) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const { id } = await params;
    const raw = (await request.json().catch(() => null)) as {
      phone?: unknown;
    } | null;
    const store = submissionGroupStore();
    const group = ownGroup(
      isUuid(id) ? await store.get(id) : null,
      ctx.accountId
    );
    if (
      !canManageSubmissionGroups(ctx.role) &&
      !(await store.openAccessLabel(group.id, ctx.userId))
    )
      throw new SgHttpError(403, 'You are not on this group', {
        code: 'not_allowed',
      });

    const checked = validateContactPhone(
      typeof raw?.phone === 'string' ? raw.phone : ''
    );
    if (!checked.ok)
      throw new SgHttpError(400, checked.error, { code: 'bad_phone' });
    const phone = checked.normalized.replace(/\D/g, '');

    const out = await submissionGroupService(ctx.accountId).addNumber(
      group.id,
      ctx.userId,
      phone
    );
    if (out.status === 'not_allowed') {
      const refusal = REFUSALS[out.code];
      throw new SgHttpError(refusal.status, refusal.message, {
        code: out.code,
      });
    }
    if (out.status === 'failed') throw new SgHttpError(502, out.reason);
    if (out.status === 'unconfirmed')
      throw new SgHttpError(
        502,
        'The number may have been added; check the group',
        { code: SEND_UNCONFIRMED }
      );
    return NextResponse.json(
      out.status === 'added'
        ? { added: true, phone }
        : { added: false, phone, inviteLink: out.inviteLink }
    );
  } catch (err) {
    if (err instanceof SgHttpError)
      return NextResponse.json(err.body, { status: err.status });
    return toErrorResponse(err);
  }
}
