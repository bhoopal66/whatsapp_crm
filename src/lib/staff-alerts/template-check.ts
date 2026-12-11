/**
 * Which WhatsApp templates a staff alert can send on the Meta number (415).
 *
 * A staff alert fills only the template's body variables
 * (`templateBodyParams`), so a template that needs any other value at send
 * time would be refused by Meta on every send:
 *   - a text header with a variable;
 *   - an image, video or document header with no stored media link (the
 *     rule `missingHeaderMedia` in whatsapp/template-send-builder.ts);
 *   - a link button with a variable.
 * Quick-reply, phone and fixed-link buttons need nothing, and a copy-code
 * button sends its example (template-send-builder.ts).
 *
 * One rule for the API (validate.ts), the sender (send.ts) and the
 * editor's template list: change it here.
 */
import { extractVariableKeys } from '@/lib/whatsapp/template-validators';
import type { MessageTemplate } from '@/types';

import { STAFF_ALERT_LIMITS } from './types';

/**
 * What the check reads of a template. Status and category are plain
 * strings, in any case: the Settings page reads them as stored.
 */
export interface StaffAlertTemplateFields extends Partial<
  Pick<
    MessageTemplate,
    'header_type' | 'header_content' | 'header_media_url' | 'buttons'
  >
> {
  status?: string | null;
  category: string;
  body_text?: string | null;
}

export const STAFF_ALERT_TEMPLATE_PROBLEMS = [
  'not_approved_utility',
  'header_needs_value',
  'button_needs_value',
  'too_many_variables',
] as const;
export type StaffAlertTemplateProblem =
  (typeof STAFF_ALERT_TEMPLATE_PROBLEMS)[number];

/** Why a staff alert cannot send this template, or null when it can. */
export function staffAlertTemplateProblem(
  t: StaffAlertTemplateFields
): StaffAlertTemplateProblem | null {
  if (
    String(t.status ?? '').toLowerCase() !== 'approved' ||
    String(t.category ?? '').toLowerCase() !== 'utility'
  ) {
    return 'not_approved_utility';
  }
  const header = t.header_type ?? null;
  if (header === 'text') {
    if (extractVariableKeys(t.header_content ?? '').length > 0) {
      return 'header_needs_value';
    }
  } else if (header && !t.header_media_url) {
    return 'header_needs_value';
  }
  for (const b of t.buttons ?? []) {
    if (b.type === 'URL' && extractVariableKeys(b.url ?? '').length > 0) {
      return 'button_needs_value';
    }
  }
  if (
    extractVariableKeys(t.body_text ?? '').length >
    STAFF_ALERT_LIMITS.templateParamsMax
  ) {
    return 'too_many_variables';
  }
  return null;
}

export function isStaffAlertTemplateUsable(
  t: StaffAlertTemplateFields
): boolean {
  return staffAlertTemplateProblem(t) === null;
}
