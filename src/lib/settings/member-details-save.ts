// What Settings → Members → Edit details saves, decided without React or
// a request so it can be tested.
//
// The dialog edits two things that live behind two routes: the name and
// login email (PATCH …/details, migration 167, only for someone the
// viewer strictly outranks: `canEditIdentityOf`) and the personal
// WhatsApp number (PUT …/whatsapp-number, migration 414, any member a
// superadmin or admin sees). Each is sent only when it changed, so an
// untouched field never costs a request or a stale-`expected_*` 409.
//
// The number is compared as digits: the field shows "+971 50 123 4567"
// for the saved "971501234567", which is no change.

import {
  memberEmailProblem,
  memberNameProblem,
  normalizeMemberDetails,
  type MemberDetailsProblem,
} from '@/lib/account/member-details';
import { memberWhatsappRequestPhone } from './member-whatsapp-number';

export type MemberDetailsSaveProblem = MemberDetailsProblem | 'whatsappInvalid';

/** What is saved now: the dialog's starting point. */
export interface MemberDetailsBaseline {
  full_name: string;
  email: string;
  /** Digits, no '+'; null when none is saved. */
  whatsapp_number: string | null;
}

/** What the fields hold. */
export interface MemberDetailsDraft {
  full_name: string;
  email: string;
  whatsapp: string;
}

/** The PATCH …/details body: each edited field with what was shown. */
export interface MemberDetailsPatchBody {
  full_name?: string;
  expected_full_name?: string;
  email?: string;
  expected_email?: string;
}

export interface MemberDetailsSavePlan {
  /** The normalised name and email (what the PATCH would store). */
  details: { full_name: string; email: string };
  nameChanged: boolean;
  emailChanged: boolean;
  numberChanged: boolean;
  /** The PATCH body, or null when neither name nor email is sent. */
  patch: MemberDetailsPatchBody | null;
  /** The PUT's `phone` (null removes), or null when the number is not sent. */
  number: { phone: string | null } | null;
  /** The first problem in a field that would be sent. */
  problem: MemberDetailsSaveProblem | null;
  /** Something changed and nothing that would be sent is refused. */
  canSave: boolean;
}

const digitsOf = (s: string | null | undefined): string | null =>
  s ? s.replace(/\D/g, '') || null : null;

/** The number field's own problem, whether or not it would be sent. */
export function memberWhatsappProblem(
  draft: string
): MemberDetailsSaveProblem | null {
  return memberWhatsappRequestPhone(draft).ok ? null : 'whatsappInvalid';
}

/**
 * What a Save would send. With `identityEditable` false the name and
 * email are never sent, whatever the fields hold.
 */
export function planMemberDetailsSave(
  baseline: MemberDetailsBaseline,
  draft: MemberDetailsDraft,
  identityEditable: boolean
): MemberDetailsSavePlan {
  const details = normalizeMemberDetails({
    full_name: draft.full_name,
    email: draft.email,
  });
  const saved = normalizeMemberDetails(baseline);
  const nameChanged = identityEditable && details.full_name !== saved.full_name;
  const emailChanged = identityEditable && details.email !== saved.email;

  const checked = memberWhatsappRequestPhone(draft.whatsapp);
  // The same digits as saved is no change and is not validated: the
  // route takes any 5-25 digits, so a saved number can be one this
  // screen's check refuses, and that must not block the other fields.
  const sameDigits =
    digitsOf(draft.whatsapp) === digitsOf(baseline.whatsapp_number);
  const numberChanged = !sameDigits;

  // A problem in a field that is not sent does not hold up the other.
  const problem =
    (nameChanged ? memberNameProblem(details.full_name) : null) ??
    (emailChanged ? memberEmailProblem(details.email) : null) ??
    (numberChanged && !checked.ok ? 'whatsappInvalid' : null);

  const patch: MemberDetailsPatchBody | null =
    nameChanged || emailChanged
      ? {
          ...(nameChanged && {
            full_name: details.full_name,
            expected_full_name: baseline.full_name,
          }),
          ...(emailChanged && {
            email: details.email,
            expected_email: baseline.email,
          }),
        }
      : null;

  return {
    details,
    nameChanged,
    emailChanged,
    numberChanged,
    patch,
    number: numberChanged && checked.ok ? { phone: checked.phone } : null,
    problem,
    canSave: (nameChanged || emailChanged || numberChanged) && !problem,
  };
}

/**
 * The message key (under `Settings.members.details`) for a number save
 * the route refused or never answered (`status` null). Once the name
 * and email went through it always says so; otherwise a 400 is the
 * number itself. Never the server's own text: the screen may be Arabic
 * or Korean.
 */
export function memberNumberFailureKey(
  status: number | null,
  detailsSaved: boolean
): 'problem.whatsappInvalid' | 'numberFailed' | 'numberOnlyFailed' {
  if (detailsSaved) return 'numberFailed';
  return status === 400 ? 'problem.whatsappInvalid' : 'numberOnlyFailed';
}

/** A member row as the roster and the dialog hold it. */
interface MemberWithDetails {
  user_id: string;
  full_name: string;
  email: string | null;
  whatsapp_number?: string | null;
}

/**
 * The member with what a save stored, or the member itself when it is
 * someone else. Used for the roster and for the open dialog's baseline,
 * so after the details saved and the number did not, a retry sends the
 * number alone instead of the old `expected_*` (a 409).
 */
export function withSavedMemberDetails<M extends MemberWithDetails>(
  member: M,
  saved: {
    user_id: string;
    full_name: string;
    email: string;
    whatsapp_number: string | null;
  }
): M {
  return member.user_id === saved.user_id
    ? {
        ...member,
        full_name: saved.full_name,
        email: saved.email,
        whatsapp_number: saved.whatsapp_number,
      }
    : member;
}

/** The digits the PUT saved: its answer, else what was sent. */
export function savedMemberNumber(
  payload: unknown,
  sent: string | null
): string | null {
  const phone =
    payload && typeof payload === 'object'
      ? (payload as { phone?: unknown }).phone
      : undefined;
  if (typeof phone === 'string') return digitsOf(phone);
  if (phone === null) return null;
  return digitsOf(sent);
}
