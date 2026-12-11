'use client';

/**
 * "Check who would get it now" for a Staff alerts rule (migration 415):
 * POSTs the rule to /api/staff-alerts/preview when opened and lists the
 * people it covers. Nothing is sent.
 *
 * STUB: the real dialog replaces this file. The props are the contract
 * with the panel and the editor.
 */
import type { StaffAlertRuleInput } from '@/lib/staff-alerts/types';

export interface StaffAlertPreviewDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The rule as it is now (saved or a draft); null while closed. */
  input: StaffAlertRuleInput | null;
  /** The workspace clock (IANA). */
  timezone: string;
}

export function StaffAlertPreviewDialog(props: StaffAlertPreviewDialogProps) {
  void props;
  return null;
}
