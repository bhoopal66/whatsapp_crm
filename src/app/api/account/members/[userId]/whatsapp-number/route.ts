// PUT /api/account/members/[userId]/whatsapp-number
//
// Body: { phone: string | null }. Records a member's personal WhatsApp
// number (migration 414, set_member_whatsapp_number). Information only:
// nothing connects to it or sends to it. null or blank clears it.
// Admin and up. [userId] is the auth user id, as in the sibling
// coordinator-phone route. The number is normalised to digits here; the
// RPC checks the role, the membership and the digit count again.

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { validateContactPhone } from '@/lib/contacts/phone-validation';
import { isUuid } from '@/lib/coordinators/errors';

export async function PUT(
  request: Request,
  { params }: { params: Promise<{ userId: string }> }
) {
  try {
    const { supabase } = await requireRole('admin');
    const { userId } = await params;
    if (!isUuid(userId)) {
      return NextResponse.json({ error: 'Invalid member id' }, { status: 400 });
    }

    const body = (await request.json().catch(() => null)) as {
      phone?: unknown;
    } | null;
    const raw = body?.phone;
    if (!body || (raw !== null && typeof raw !== 'string')) {
      return NextResponse.json(
        { error: 'Send a phone number, or null to remove it.' },
        { status: 400 }
      );
    }

    let phone: string | null = null;
    if (typeof raw === 'string' && raw.trim() !== '') {
      const checked = validateContactPhone(raw, 'WhatsApp number');
      if (!checked.ok) {
        return NextResponse.json({ error: checked.error }, { status: 400 });
      }
      phone = checked.normalized.replace(/\D/g, '');
    }

    const { data, error } = await supabase.rpc('set_member_whatsapp_number', {
      p_user_id: userId,
      p_phone: phone,
    });
    if (error) {
      if (error.code === '42501') {
        return NextResponse.json(
          { error: 'Only a superadmin or admin can set a WhatsApp number.' },
          { status: 403 }
        );
      }
      if (error.code === '22023' && error.hint === 'not_a_member') {
        return NextResponse.json(
          { error: 'That person is not a member of this workspace.' },
          { status: 404 }
        );
      }
      if (error.code === '22023' && error.hint === 'invalid_phone') {
        return NextResponse.json(
          {
            error:
              'Enter the number with its country code, for example +971 50 123 4567.',
          },
          { status: 400 }
        );
      }
      console.error(
        '[PUT /api/account/members/[userId]/whatsapp-number]',
        error
      );
      return NextResponse.json(
        { error: 'Could not save the WhatsApp number.' },
        { status: 500 }
      );
    }
    return NextResponse.json({ phone: (data as string | null) ?? null });
  } catch (err) {
    return toErrorResponse(err);
  }
}
