/**
 * Who may use the staff assistant right now: the one check its question
 * route and the two routes of a proposed note share, so a note cannot be
 * saved where a question could not be asked.
 */
import type { AccountContext } from '@/lib/auth/account';
import { canUseChatAssistant } from '@/lib/auth/roles';

import { readStaffAssistEnabled } from './settings';

export interface StaffAssistRefusal {
  code: 'staff_assist_role' | 'staff_assist_off';
  error: string;
}

/**
 * Null when they may. Role and department first (agent and up, not a
 * bank guest, outside a restricted sales department), then the
 * workspace's switch, which fails closed.
 */
export async function staffAssistRefusal(
  account: Pick<
    AccountContext,
    'supabase' | 'accountId' | 'role' | 'salesRestricted'
  >
): Promise<StaffAssistRefusal | null> {
  if (!canUseChatAssistant(account.role) || account.salesRestricted)
    return {
      code: 'staff_assist_role',
      error: 'The assistant is not available for your role.',
    };
  if (!(await readStaffAssistEnabled(account.supabase, account.accountId)))
    return {
      code: 'staff_assist_off',
      error: 'The assistant is switched off for this workspace.',
    };
  return null;
}
