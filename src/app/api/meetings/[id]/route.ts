// ============================================================
// /api/meetings/[id] — one meeting: read, change, cancel (106).
// Reads under the caller's RLS client (404 when they can't see it);
// a PATCH is the host's alone; cancelling needs `meeting_can_manage`
// (host, owner, admin). A PATCH that
// takes access away closes and cuts the seats of the people who lost it.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';
import { NextResponse } from 'next/server';

import { toErrorResponse } from '@/lib/auth/account';
import {
  CHOOSE_VISIBLE,
  maySee,
  visiblePeople,
} from '@/lib/auth/people-visibility';
import { hasMinRole, isAccountRole } from '@/lib/auth/roles';
import { cutSeats } from '@/lib/meetings/cut';
import {
  diffInvitees,
  isUuid,
  parseMeetingPatch,
  presenceCutoff,
} from '@/lib/meetings/requests';
import {
  jsonError,
  loadMeeting,
  meetingDbErrorResponse,
  readErrorResponse,
  readJson,
  requireMeetingsUser,
  rpcFlag,
  supabaseAdmin,
  type Params,
} from '@/lib/meetings/server';
import {
  MEETING_COLUMNS,
  PARTICIPANT_COLUMNS,
  type MeetingRow,
} from '@/lib/meetings/types';

const NOT_FOUND = 'Meeting not found';

/**
 * After a PATCH left the meeting closed to the workspace: close the open
 * seats of everyone who can no longer see it (not the host, not an
 * invitee, not a live owner/admin of its workspace) and cut their
 * Cloudflare sessions. Their next heartbeat is refused by RLS anyway;
 * this stops media a client that ignores the 404 is already pulling.
 *
 * Best-effort: the edit itself is committed, so a failure here is
 * logged, never answered. Judged from the state, not the diff, so a
 * repeated PATCH finishes what a failed one left.
 */
async function evictSeatsWithoutAccess(
  supabase: SupabaseClient,
  meeting: MeetingRow,
  invitees: readonly string[]
): Promise<void> {
  const { data: open, error } = await supabase
    .from('meeting_participants')
    .select('id, user_id, cf_session_id')
    .eq('meeting_id', meeting.id)
    .is('left_at', null);
  if (error) {
    console.error('[meetings] reading seats to evict failed', error);
    return;
  }
  const keep = new Set(
    [meeting.host_user_id, ...invitees].map((u) => u.toLowerCase())
  );
  const candidates = (open ?? []).filter(
    (s) => !keep.has(String(s.user_id).toLowerCase())
  );
  if (candidates.length === 0) return;

  const admin = supabaseAdmin();
  const { data: profiles, error: profErr } = await admin
    .from('profiles')
    .select('user_id, account_role')
    .eq('account_id', meeting.account_id)
    .in('user_id', [...new Set(candidates.map((s) => s.user_id))])
    .is('deactivated_at', null);
  if (profErr) {
    console.error('[meetings] reading roles to evict failed', profErr);
    return;
  }
  const admins = new Set(
    (profiles ?? [])
      // account_role, never the legacy `role` column: anyone may write
      // that one on their own row.
      .filter(
        (p) =>
          isAccountRole(p.account_role) && hasMinRole(p.account_role, 'admin')
      )
      .map((p) => p.user_id as string)
  );
  const evicted = candidates.filter((s) => !admins.has(s.user_id));
  if (evicted.length === 0) return;

  const { error: closeErr } = await admin
    .from('meeting_participants')
    .update({ left_at: new Date().toISOString() })
    .in(
      'id',
      evicted.map((s) => s.id)
    )
    .is('left_at', null);
  if (closeErr) console.error('[meetings] closing seats failed', closeErr);
  await cutSeats(evicted);
}

/**
 * GET → `{ meeting, invitee_user_ids, participants, can_manage,
 * chat_count, removed? }`. `participants` are the present seats
 * (hand_raised_at included); `chat_count` counts the chat lines (not
 * reactions). `removed` (`[{ user_id, removed_at }]`, 110) is there only
 * for a caller who can manage the meeting. `meeting` is the whole row, so
 * it carries `locked_at`, `recording_started_at` and `recording_by` once
 * 176 is applied, and leaves them out before that.
 */
export async function GET(_request: Request, { params }: Params) {
  try {
    const { supabase, accountId } = await requireMeetingsUser();
    const { id } = await params;
    if (!isUuid(id)) return jsonError('Invalid meeting id', 400);

    const [loaded, invitees, present, canManage, chat, removed] =
      await Promise.all([
        loadMeeting(supabase, accountId, id),
        supabase
          .from('meeting_invitees')
          .select('user_id')
          .eq('meeting_id', id),
        supabase
          .from('meeting_participants')
          .select(PARTICIPANT_COLUMNS)
          .eq('meeting_id', id)
          .is('left_at', null)
          .gt('last_seen_at', presenceCutoff(Date.now())),
        rpcFlag(supabase, 'meeting_can_manage', id),
        supabase
          .from('meeting_messages')
          .select('id', { count: 'exact', head: true })
          .eq('meeting_id', id)
          .eq('kind', 'chat'),
        supabase
          .from('meeting_removed_users')
          .select('user_id, removed_at')
          .eq('meeting_id', id)
          .order('removed_at', { ascending: true }),
      ]);
    if (loaded.error) return readErrorResponse(loaded.error);
    if (canManage.error) return readErrorResponse(canManage.error);
    if (!loaded.meeting) return jsonError(NOT_FOUND, 404);
    if (chat.error) return readErrorResponse(chat.error);
    // Not an empty list: the edit dialog saves the invitees it was shown,
    // so a failed read would PATCH every invitee away and evict them.
    if (invitees.error) return readErrorResponse(invitees.error);
    if (present.error) return readErrorResponse(present.error);
    // RLS also shows a person their own removal: only a manager gets the list.
    if (canManage.allowed && removed.error) {
      return readErrorResponse(removed.error);
    }
    return NextResponse.json({
      meeting: loaded.meeting,
      invitee_user_ids: (invitees.data ?? []).map((r) => r.user_id),
      participants: present.data ?? [],
      can_manage: canManage.allowed,
      chat_count: chat.count ?? 0,
      ...(canManage.allowed ? { removed: removed.data ?? [] } : {}),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/** PATCH → `{ meeting, invitee_user_ids }`. */
export async function PATCH(request: Request, { params }: Params) {
  try {
    const { supabase, accountId, userId } = await requireMeetingsUser();
    const { id } = await params;
    if (!isUuid(id)) return jsonError('Invalid meeting id', 400);
    const body = await readJson(request);

    const loaded = await loadMeeting(supabase, accountId, id);
    if (loaded.error) return readErrorResponse(loaded.error);
    const current = loaded.meeting;
    if (!current) return jsonError(NOT_FOUND, 404);
    // Editing is the organiser's alone, owners and admins included: a
    // meeting is someone's invitation, and its title, time and invitee
    // list are theirs to change. An admin still cancels (DELETE), ends
    // and moderates through their own routes.
    if (current.host_user_id.toLowerCase() !== userId.toLowerCase()) {
      return jsonError('Only the organiser can edit this meeting', 403);
    }
    if (current.status !== 'scheduled') {
      return jsonError('This meeting has ended or was cancelled', 409);
    }
    const parsed = parseMeetingPatch(body, current);
    if (!parsed.ok) return jsonError(parsed.error, 400);
    const { meeting: values, inviteeUserIds } = parsed.values;

    const { data: inv, error: invErr } = await supabase
      .from('meeting_invitees')
      .select('user_id')
      .eq('meeting_id', id);
    if (invErr)
      return meetingDbErrorResponse(invErr, 'Failed to load invitees');
    let invitees = (inv ?? []).map((r) => r.user_id as string);
    const { add, remove } =
      inviteeUserIds === undefined
        ? { add: [], remove: [] }
        : diffInvitees(invitees, inviteeUserIds);
    // Whoever is invited already stays; a new person must be one the
    // organiser may see (449).
    if (add.length > 0) {
      const visible = await visiblePeople(supabase);
      if (add.some((id) => !maySee(visible, id)))
        return jsonError(CHOOSE_VISIBLE, 400);
    }
    let meeting = current;
    let meetingSaved = false;
    let removedInvitees = false;
    let failure: NextResponse | null = null;
    // Removals first: someone taken off is not told that the meeting they
    // are no longer in has moved (278), and whoever lost access is evicted
    // below whatever happens next.
    if (remove.length > 0) {
      const { error } = await supabase
        .from('meeting_invitees')
        .delete()
        .eq('meeting_id', id)
        .in('user_id', remove);
      if (error)
        return meetingDbErrorResponse(error, 'Failed to update invitees');
      removedInvitees = true;
      invitees = invitees.filter((u) => !remove.includes(u));
    }
    // The row before the additions: an invitee added in the same save is
    // invited to the time it now has, never the old one. A failure after
    // the first write answers `saved: true`, so the dialog reloads.
    if (Object.keys(values).length > 0) {
      const { data, error } = await supabase
        .from('meetings')
        .update(values)
        .eq('account_id', accountId)
        .eq('id', id)
        .select(MEETING_COLUMNS)
        .maybeSingle();
      if (error)
        failure = meetingDbErrorResponse(error, 'Failed to update meeting');
      else if (!data) failure = jsonError(NOT_FOUND, 404);
      else {
        meeting = data;
        meetingSaved = true;
      }
    }
    if (!failure && add.length > 0) {
      const { error } = await supabase.from('meeting_invitees').insert(
        add.map((user_id) => ({
          meeting_id: id,
          account_id: current.account_id,
          user_id,
        }))
      );
      if (error) {
        failure = meetingDbErrorResponse(error, 'Failed to invite people');
      } else {
        invitees = [...invitees, ...add];
      }
    }
    if (
      !meeting.open_to_workspace &&
      (removedInvitees || current.open_to_workspace)
    ) {
      await evictSeatsWithoutAccess(supabase, meeting, invitees);
    }
    if (failure) {
      if (!meetingSaved && !removedInvitees) return failure;
      const { error } = (await failure.json()) as { error: string };
      return NextResponse.json(
        { error, saved: true },
        { status: failure.status }
      );
    }

    return NextResponse.json({ meeting, invitee_user_ids: invitees });
  } catch (err) {
    return toErrorResponse(err);
  }
}

/** DELETE → cancels (status 'cancelled'); `{ meeting }`. */
export async function DELETE(_request: Request, { params }: Params) {
  try {
    const { supabase, accountId } = await requireMeetingsUser();
    const { id } = await params;
    if (!isUuid(id)) return jsonError('Invalid meeting id', 400);

    const [loaded, canManage] = await Promise.all([
      loadMeeting(supabase, accountId, id),
      rpcFlag(supabase, 'meeting_can_manage', id),
    ]);
    if (loaded.error) return readErrorResponse(loaded.error);
    if (canManage.error) return readErrorResponse(canManage.error);
    if (!loaded.meeting) return jsonError(NOT_FOUND, 404);
    if (!canManage.allowed) {
      return jsonError(
        'Only the host or an admin can cancel this meeting',
        403
      );
    }
    if (loaded.meeting.status !== 'scheduled') {
      return jsonError('This meeting has ended or was cancelled', 409);
    }
    // Before the update, as in end: entering 'cancelled' closes them.
    const seats = await supabase
      .from('meeting_participants')
      .select('cf_session_id')
      .eq('meeting_id', id)
      .is('left_at', null);
    if (seats.error) return readErrorResponse(seats.error);
    const { data, error } = await supabase
      .from('meetings')
      .update({ status: 'cancelled' })
      .eq('account_id', accountId)
      .eq('id', id)
      .eq('status', 'scheduled')
      .select(MEETING_COLUMNS)
      .maybeSingle();
    if (error) return meetingDbErrorResponse(error, 'Failed to cancel meeting');
    if (!data) return jsonError('This meeting has ended or was cancelled', 409);
    await cutSeats(seats.data ?? []);
    return NextResponse.json({ meeting: data });
  } catch (err) {
    return toErrorResponse(err);
  }
}
