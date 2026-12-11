'use client';

/**
 * The Staff alerts rule editor (migration 415).
 *
 * STUB: the real editor replaces this file. The exported types and the
 * component's props are the contract with staff-alerts-panel.tsx.
 */
import type {
  StaffAlertRule,
  StaffAlertRuleInput,
} from '@/lib/staff-alerts/types';
import type { AudienceMember, ChannelLike } from '@/lib/staff-alerts/view';

/** An active member (deactivated ones are left out by the panel). */
export interface StaffAlertEditorMember extends AudienceMember {
  full_name: string;
}

export interface StaffAlertEditorTeam {
  id: string;
  name: string;
  member_ids: string[];
}

/** A message_templates row; the editor offers approved Utility ones. */
export interface StaffAlertEditorTemplate {
  id: string;
  name: string;
  language: string | null;
  category: string;
  status: string;
  body_text: string;
}

export interface StaffAlertEditorContext {
  members: StaffAlertEditorMember[];
  teams: StaffAlertEditorTeam[];
  /** As /api/whatsapp/channels returns them; the editor offers company numbers only. */
  channels: ChannelLike[];
  templates: StaffAlertEditorTemplate[];
  /** The workspace clock (IANA), from GET /api/staff-alerts. */
  timezone: string;
  /** The signed-in admin: the preview's sample name, and whether a test can go to them. */
  me: { user_id: string; full_name: string; has_number: boolean };
}

export interface StaffAlertEditorProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** null: a new rule (POST); else the rule being edited (PUT). */
  ruleId: string | null;
  /** newDraft(...), ruleToInput(rule) or duplicateInput(...). */
  initial: StaffAlertRuleInput;
  context: StaffAlertEditorContext;
  /** After a successful save; the panel refreshes its list. */
  onSaved: (rule: StaffAlertRule) => void;
}

export function StaffAlertEditor(props: StaffAlertEditorProps) {
  void props;
  return null;
}
