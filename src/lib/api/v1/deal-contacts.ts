// ============================================================
// The people on a deal in the public API (migration 474), shaped
// without I/O.
// ============================================================

import {
  isDealContactRole,
  type DealContactRole,
} from '@/lib/pipelines/deal-contacts';
import type { ApiPerson, People } from './deals';

export const DEAL_CONTACT_COLUMNS =
  'deal_id, contact_id, role, added_by, created_at, updated_at';

export interface ApiDealContact {
  contact_id: string;
  role: DealContactRole;
  /** Who put them on the deal; null when it came through the API. */
  added_by: ApiPerson | null;
  created_at: string;
  updated_at: string;
}

type Row = Record<string, unknown>;

/** A row as the API shows it; null for a row with an unknown role. */
export function serializeDealContact(
  r: Row,
  people: People
): ApiDealContact | null {
  if (!isDealContactRole(r.role)) return null;
  const by = typeof r.added_by === 'string' && r.added_by ? r.added_by : null;
  return {
    contact_id: r.contact_id as string,
    role: r.role,
    added_by: by
      ? { user_id: by, name: people.nameOfUser.get(by) ?? null }
      : null,
    created_at: r.created_at as string,
    updated_at: r.updated_at as string,
  };
}
