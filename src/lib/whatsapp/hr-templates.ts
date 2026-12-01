// HR templates: a WhatsApp template whose name starts with `hr_` is for
// the HR department. When a person sends a template to a customer, only
// HR staff (`profiles.department`, migration 192) and owners/admins may
// see or use one; everyone else is never offered it, and a send naming
// one is refused by the route before anything goes out.
//
// The admin-only management screens (Settings → Templates, automations,
// Compass, the journey bot) and the automated senders are not affected.
// Pure: the pickers and the send routes share it.

import { hasMinRole, isBankGuest, type AccountRole } from '@/lib/auth/roles';
import type { Department } from '@/lib/auth/departments';

/** The machine code a send route answers a refused HR template with. */
export const HR_TEMPLATE_REFUSAL_CODE = 'hr_template';

/** The route's own words for that refusal. */
export const HR_TEMPLATE_REFUSAL_MESSAGE =
  'This template is for the HR team only.';

/** True for a template named `hr_…` (any case, surrounding spaces ignored). */
export function isHrTemplate(name: unknown): boolean {
  return (
    typeof name === 'string' && name.trim().toLowerCase().startsWith('hr_')
  );
}

export interface HrTemplateViewer {
  /** Null while the profile loads: nothing HR is shown until it has. */
  role: AccountRole | null | undefined;
  department: Department | null | undefined;
}

/** HR staff, owners and admins may send HR templates; a bank guest never. */
export function mayUseHrTemplates(viewer: HrTemplateViewer): boolean {
  if (!viewer.role || isBankGuest(viewer.role)) return false;
  return hasMinRole(viewer.role, 'admin') || viewer.department === 'hr';
}

/** The templates this person may be offered to send, in the order given. */
export function visibleToSender<T extends { name: string }>(
  templates: readonly T[],
  viewer: HrTemplateViewer
): T[] {
  if (mayUseHrTemplates(viewer)) return [...templates];
  return templates.filter((t) => !isHrTemplate(t.name));
}

/** True when this person may not send a template of this name. */
export function refusesHrTemplate(
  name: unknown,
  viewer: HrTemplateViewer
): boolean {
  return isHrTemplate(name) && !mayUseHrTemplates(viewer);
}

/** A send route's 403 for an HR template from someone outside HR. */
export function isHrTemplateRefusal(status: number, payload: unknown): boolean {
  return (
    status === 403 &&
    typeof payload === 'object' &&
    payload !== null &&
    (payload as { code?: unknown }).code === HR_TEMPLATE_REFUSAL_CODE
  );
}
