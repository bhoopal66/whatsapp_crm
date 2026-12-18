/**
 * Shared by the morning brief's two runs (453): the brief and the team
 * leader's noon alert. Server-only; `admin` is the service role.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import type { StaffAlertSendOutcome } from '@/lib/staff-alerts/send';

export function firstName(fullName: string | null): string | null {
  const first = (fullName ?? '').trim().split(/\s+/)[0];
  return first ? first : null;
}

/** Records a send's outcome; `logText` must hold no customer name. */
export async function finish(
  admin: SupabaseClient,
  sendId: string,
  outcome: StaffAlertSendOutcome,
  logText: string
): Promise<void> {
  const sent = outcome.outcome === 'sent';
  const { error } = await admin.rpc('staff_alert_finish', {
    p_send_id: sendId,
    p_outcome: sent
      ? 'sent'
      : outcome.outcome === 'skipped'
        ? 'skipped'
        : 'failed',
    p_message_text: sent ? logText : null,
    p_provider_message_id:
      outcome.outcome === 'sent' ? outcome.messageId : null,
    // A gateway that did not answer may have sent it: not "refused".
    p_error:
      outcome.outcome === 'sent'
        ? null
        : outcome.error.replace(/^gateway_unavailable/, 'uncertain'),
    p_retry_at: null,
  });
  if (error)
    console.error(
      '[morning-brief] could not record send',
      sendId,
      error.message
    );
}
