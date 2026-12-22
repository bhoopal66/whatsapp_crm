// ============================================================
// GET /api/whatsapp/channels — every connected WhatsApp number, with
// its name and who it is allocated to. Backs Settings → WhatsApp.
//
// Allocation comes in two parts (migration 071): `member_ids` is the
// people ticked by hand, `team_ids` the teams allocated to the number,
// and `team_member_ids` the people who have it through one of those
// teams (members and leaders, kept current by triggers). A number is
// shared only when both people lists are empty and `access_restricted`
// (314) is false.
//
// Admin-only, like the rest of the WhatsApp settings. Credentials are
// never selected, let alone returned — this is also why it reads the
// table directly instead of going through `loadChannels`, which
// decrypts every token and would fail the whole list over one row
// saved under a rotated ENCRYPTION_KEY.
//
// The admins' note on a number (465) is read apart, by the server: no
// session may read that column.
// ============================================================

import { NextResponse } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { isBankGuest } from '@/lib/auth/roles';
import type { WhatsAppProvider } from '@/lib/whatsapp/channels';
import { personalNumbersAdmin } from '@/lib/whatsapp/personal-numbers';

interface ChannelListRow {
  id: string;
  provider: WhatsAppProvider;
  label: string | null;
  phone_number_id: string;
  waba_id: string | null;
  is_primary: boolean;
  /** A person's own number (migration 190); `user_id` is its owner. */
  is_personal: boolean;
  user_id: string | null;
  /** Limited by an admin (314): nobody allocated = owners and admins. */
  access_restricted: boolean;
  status: string;
  registered_at: string | null;
  connected_at: string | null;
  updated_at: string | null;
  /** When `status` last changed (464). */
  status_changed_at: string | null;
  last_registration_error: string | null;
  mirror_inbound_media: boolean | null;
  created_at: string | null;
}

interface AllocationRow {
  config_id: string;
  user_id: string;
  direct: boolean;
  via_team: boolean;
}

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('admin');

    const [channelsRes, membersRes, teamsRes, profilesRes] = await Promise.all([
      supabase
        .from('whatsapp_config')
        .select(
          'id, provider, label, phone_number_id, waba_id, is_primary, is_personal, user_id, access_restricted, status, registered_at, connected_at, updated_at, status_changed_at, last_registration_error, mirror_inbound_media, created_at'
        )
        .eq('account_id', accountId)
        .order('created_at', { ascending: true }),
      supabase
        .from('whatsapp_channel_members')
        .select('config_id, user_id, direct, via_team')
        .eq('account_id', accountId),
      supabase
        .from('whatsapp_channel_teams')
        .select('config_id, team_id')
        .eq('account_id', accountId),
      // Staff only, filtered below: a bank guest is never a number's
      // user. In code, not in the query: a database without migration
      // 082 rejects the `bank_guest` literal.
      supabase
        .from('profiles')
        .select('user_id, account_role')
        .eq('account_id', accountId),
    ]);
    const notesRes = await personalNumbersAdmin()
      .from('whatsapp_config')
      .select('id, note')
      .eq('account_id', accountId)
      .eq('automation_only', false);

    // All five or nothing: a missing roster would read as "nobody is
    // allocated", and saving that back would silently un-allocate
    // everyone. The same goes for the team list, and a missing note would
    // be written over.
    if (
      channelsRes.error ||
      membersRes.error ||
      teamsRes.error ||
      profilesRes.error ||
      notesRes.error
    ) {
      console.error(
        '[whatsapp/channels] load failed:',
        channelsRes.error ??
          membersRes.error ??
          teamsRes.error ??
          profilesRes.error ??
          notesRes.error
      );
      return NextResponse.json(
        { error: 'Failed to load WhatsApp numbers' },
        { status: 500 }
      );
    }

    const rows = (channelsRes.data ?? []) as ChannelListRow[];
    // Only people still on the account. An allocation row outlives a
    // member who was moved off it (the FK is to auth.users); it grants
    // nothing — can_view_* checks membership first — but listing it
    // would show a ghost, and sending it back on save would be rejected
    // as "not a member of this account".
    const current = new Set(
      (profilesRes.data ?? [])
        .filter((p) => !isBankGuest(p.account_role))
        .map((p) => p.user_id as string)
    );
    const push = (map: Map<string, string[]>, key: string, id: string) => {
      const list = map.get(key) ?? [];
      list.push(id);
      map.set(key, list);
    };
    // One row per person; a person can hold it both ways at once, and
    // each list says only how. Saving `member_ids` back sets the direct
    // list alone (set_channel_members), so a team's people must never
    // leak into it — they would stay after the team was taken off.
    const directByChannel = new Map<string, string[]>();
    const viaTeamByChannel = new Map<string, string[]>();
    for (const m of (membersRes.data ?? []) as AllocationRow[]) {
      if (!current.has(m.user_id)) continue;
      if (m.direct) push(directByChannel, m.config_id, m.user_id);
      if (m.via_team) push(viaTeamByChannel, m.config_id, m.user_id);
    }
    const teamsByChannel = new Map<string, string[]>();
    for (const t of teamsRes.data ?? []) {
      push(teamsByChannel, t.config_id as string, t.team_id as string);
    }

    const noteByChannel = new Map(
      (notesRes.data ?? []).map((n) => [
        n.id as string,
        n.note as string | null,
      ])
    );

    // How many chats sit on each number — the admin's sense of scale
    // before allocating or disconnecting it. One head-count per number;
    // an account has a handful.
    const counts = await Promise.all(
      rows.map((r) =>
        supabase
          .from('conversations')
          .select('id', { count: 'exact', head: true })
          .eq('account_id', accountId)
          .eq('channel_id', r.id)
          // Null, never 0, when it could not be counted: the screen shows
          // it before disconnecting the number.
          .then(({ count, error }) => (error ? null : count))
      )
    );

    return NextResponse.json({
      channels: rows.map((r, i) => ({
        ...r,
        note: noteByChannel.get(r.id) ?? null,
        member_ids: directByChannel.get(r.id) ?? [],
        team_ids: teamsByChannel.get(r.id) ?? [],
        team_member_ids: viaTeamByChannel.get(r.id) ?? [],
        conversation_count: counts[i],
      })),
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
