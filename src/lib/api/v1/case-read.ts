// ============================================================
// Public API v1 — the reads behind /api/v1/cases (scope cases:read).
//
// Every read is made AS THE KEY'S CREATOR through the case screens' own
// paths (see lib/api/v1/cases.ts): case_inbox with them as the actor,
// and loadCaseForCaller (the case's account against the key's account,
// then their live case role). A case they cannot open is "not found".
// ============================================================

import type { SupabaseClient } from '@supabase/supabase-js';

import { CaseHttpError, loadCaseForCaller } from '@/lib/cases/http';
import { caseStore, caseToolsStore } from '@/lib/cases/server';
import type { Case } from '@/lib/cases/types';
import type { CaseChecklist } from '@/lib/cases/tools';

/** A key whose creator was removed reads no cases. */
export const NO_CREATOR =
  "This key's creator is no longer in the workspace: create a new key to read cases";

/** A customer's cases looked at, newest first; more is not a real customer. */
export const CONTACT_CASES_MAX = 20;

export interface CaseReader {
  accountId: string;
  /** The key's creator: the person the case reads are made as. */
  userId: string;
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
