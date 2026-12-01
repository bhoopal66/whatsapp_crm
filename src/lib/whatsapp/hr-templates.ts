// HR templates: a WhatsApp template whose name starts with `hr_` is for
// the HR department. When a person sends a template to a customer, HR
// staff (`profiles.department`, migration 192) see and use ONLY those,
// everyone else never sees them, and owners/admins see every template
// (user's rules, 2026-12-01). A send outside these rules is refused by
// the route before anything goes out.
//
// The admin-only management screens (Settings → Templates, automations,
// Compass, the journey bot) and the automated senders are not affected.
// Pure: the pickers and the send routes share it.

import { hasMinRole, isBankGuest, type AccountRole } from '@/lib/auth/roles';
import type { Department } from '@/lib/auth/departments';

/** The machine code a send route answers a refused HR template with. */
export const HR_TEMPLATE_REFUSAL_CODE = 'hr_template';

/** The route's own words for that refusal: an `hr_` template from outside HR. */
export const HR_TEMPLATE_REFUSAL_MESSAGE =
  'This template is for the HR team only.';

/** The route's words when HR staff name a template that is not `hr_`. */
export const HR_STAFF_TEMPLATE_REFUSAL_MESSAGE =
  'HR staff can send only HR templates.';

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

/**
 * Whether this person may send a template of this name: owners and admins
 * any; HR staff only `hr_…`; everyone else (a bank guest included) never
 * `hr_…`. Nothing while the profile is unknown.
 */
export function mayUseTemplate(
  name: unknown,
  viewer: HrTemplateViewer
): boolean {
  if (!viewer.role) return false;
  if (!isBankGuest(viewer.role) && hasMinRole(viewer.role, 'admin'))
    return true;
  const hrStaff = !isBankGuest(viewer.role) && viewer.department === 'hr';
  return hrStaff ? isHrTemplate(name) : !isHrTemplate(name);
}

/** The templates this person may be offered to send, in the order given. */
export function visibleToSender<T extends { name: string }>(
  templates: readonly T[],
  viewer: HrTemplateViewer
): T[] {
  return templates.filter((t) => mayUseTemplate(t.name, viewer));
}

/**
 * True when this person may not send a template of this name. A send that
 * names no template (text, media) is never refused here.
 */
export function refusesHrTemplate(
  name: unknown,
  viewer: HrTemplateViewer
): boolean {
  if (typeof name !== 'string' || !name.trim()) return false;
  return !mayUseTemplate(name, viewer);
}

/** The route's words for a refused template of this name. */
export function hrTemplateRefusalMessage(name: unknown): string {
  return isHrTemplate(name)
    ? HR_TEMPLATE_REFUSAL_MESSAGE
    : HR_STAFF_TEMPLATE_REFUSAL_MESSAGE;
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
