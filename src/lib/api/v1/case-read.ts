// ============================================================
// Public API v1 — the reads behind /api/v1/cases (scope cases:read).
//
// Every read is made AS THE KEY'S CREATOR through the case screens' own
// paths (see lib/api/v1/cases.ts): case_inbox with them as the actor,
// and loadCaseForCaller (the case's account against the key's account,
// then their live case role). A case they cannot open is "not found".
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { isSalesRestricted, toDepartment } from '@/lib/auth/departments';
import { hasMinRole, type AccountRole } from '@/lib/auth/roles';
import { CaseHttpError, loadCaseForCaller } from '@/lib/cases/http';
import { caseStore, caseToolsStore } from '@/lib/cases/server';
import type { Case } from '@/lib/cases/types';
import type { CaseChecklist } from '@/lib/cases/tools';

/** A key whose creator was removed reads no cases. */
export const NO_CREATOR =
  "This key's creator is no longer in the workspace: create a new key to read cases";

/** A key whose creator's department is kept out of the sales areas reads no cases. */
export const DEPARTMENT_RESTRICTED =
  "This key's creator's department does not have access to cases";

/** A customer's cases looked at, newest first; more is not a real customer. */
export const CONTACT_CASES_MAX = 20;

export interface CaseReader {
  accountId: string;
  /** The key's creator: the person the case reads are made as. */
  userId: string;
}

/**
 * Whether the key's creator is kept out of the sales areas, cases among
 * them, by their department in the key's workspace (migration 192). Every
 * case route of the app refuses such a person (`assertSalesAccess`), and
 * the key reads as its creator, so the key is refused too. Decided as
 * getCurrentAccount decides it: their profile in THIS workspace (a login
 * can hold several), owners and admins exempt, and a failed
 * department_restricted read is not a refusal. A creator with no profile
 * here is not restricted: the case reads refuse them anyway.
 */
export async function creatorSalesRestricted(
  db: SupabaseClient,
  reader: CaseReader
): Promise<boolean> {
  const { data, error } = await db
    .from('profiles')
    .select('account_role, department')
    .eq('user_id', reader.userId)
    .eq('account_id', reader.accountId)
    .maybeSingle();
  if (error) throw error;
  const profile = data as {
    account_role: AccountRole | null;
    department: unknown;
  } | null;
  const role = profile?.account_role ?? null;
  if (!role || hasMinRole(role, 'admin')) return false;
  const { data: restricted, error: rpcError } = await db.rpc(
    'department_restricted',
    {
      p_account: reader.accountId,
      p_department: toDepartment(profile?.department),
    }
  );
  if (rpcError) {
    console.error('[v1 cases] department_restricted:', rpcError.message);
    return false;
  }
  return isSalesRestricted({ role, restricted: restricted === true });
}

/** One case with its checklist, or null when the reader may not open it. */
export async function readCaseForKey(
  reader: CaseReader,
  caseId: string
): Promise<{ case: Case; checklist: CaseChecklist } | null> {
  let c: Case;
  try {
    ({ case: c } = await loadCaseForCaller(
      reader,
      caseId,
      caseStore(reader.accountId)
    ));
  } catch (err) {
    if (err instanceof CaseHttpError && err.status === 404) return null;
    throw err;
  }
  const checklist = await caseToolsStore().checklist(c.id);
  return { case: c, checklist };
}

/** The ids of a contact's cases in this workspace, newest first. */
export async function contactCaseIds(
  db: SupabaseClient,
  accountId: string,
  contactId: string
): Promise<string[]> {
  const { data, error } = await db
    .from('cases')
    .select('id')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('opened_at', { ascending: false })
    .limit(CONTACT_CASES_MAX);
  if (error) throw error;
  return ((data ?? []) as { id: string }[]).map((r) => String(r.id));
}
