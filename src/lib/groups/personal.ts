// ============================================================
// Groups on a staff member's personal OpenWA number (migration 388).
// The CRM reads them and replies in them (SQL decides who); it never
// manages them. Changing members, links, icon, settings or managers, or
// leaving/deleting, would act on the person's own phone, so every such
// route refuses a personal group for everyone, admins too.
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { GroupHttpError } from './server';

export const PERSONAL_GROUP_READ_ONLY = 'personal_group_read_only';

/** 409 `{ error: 'personal_group_read_only' }` through `groupErrorResponse`. */
export function personalGroupReadOnly(): GroupHttpError {
  return new GroupHttpError(
    409,
    PERSONAL_GROUP_READ_ONLY,
    PERSONAL_GROUP_READ_ONLY
  );
}

/**
 * Throw the 409 when `group` lives on a personal number. A row read
 * without `personal_owner_id` is asked once (through the caller's
 * client, which could already read the row); a failed read is 503 and
 * no row is 404, never a pass.
 */
export async function refusePersonalGroup(
  supabase: SupabaseClient,
  group: { id: string; personal_owner_id?: string | null }
): Promise<void> {
  let owner = group.personal_owner_id;
  if (owner === undefined) {
    const { data, error } = await supabase
      .from('whatsapp_groups')
      .select('personal_owner_id')
      .eq('id', group.id)
      .maybeSingle();
    if (error) {
      console.error('[groups] personal check failed', error.code);
      throw new GroupHttpError(503, 'unavailable', 'Could not load the group');
    }
    // No row through the caller's client: a group they cannot see (or
    // one deleted meanwhile) is not found, never a pass.
    if (!data) throw new GroupHttpError(404, 'not_found', 'Group not found');
    owner = (data as { personal_owner_id?: string | null }).personal_owner_id;
  }
  if (owner) throw personalGroupReadOnly();
}
