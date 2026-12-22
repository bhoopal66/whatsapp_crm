// ============================================================
// The people on a deal (migration 465): the roles, shared by the deal
// form and the public API so both refuse what the database's CHECK
// would.
// ============================================================

/** 465's deal_contacts_role_check, in the order the form lists them. */
export const DEAL_CONTACT_ROLES = [
  'champion',
  'decision_maker',
  'influencer',
  'blocker',
  'user',
  'other',
] as const;
export type DealContactRole = (typeof DEAL_CONTACT_ROLES)[number];

export function isDealContactRole(v: unknown): v is DealContactRole {
  return (DEAL_CONTACT_ROLES as readonly unknown[]).includes(v);
}
