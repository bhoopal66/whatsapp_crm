// ============================================================
// Settings → Members → "Add person": everything the dialog decides that
// does not need a DOM, so it is tested in the node environment.
//
// One submit adds the person (POST /api/account/members creates the
// login, or adds an existing one and ignores the name and password),
// then three follow-ups: the department (PATCH
// /api/account/members/[userId]), the team (PATCH /api/account/teams/[id],
// the same save Settings → Teams makes) and the personal WhatsApp number
// (PUT /api/account/members/[userId]/whatsapp-number), last. A
// follow-up that fails never undoes the add; the result step says where
// to finish it by hand.
//
// The password is only ever an argument or a return value here: it is
// never logged, stored or put in a URL.
// ============================================================

import {
  EMAIL_HAS_LOGIN,
  MIN_PASSWORD_LENGTH,
  type AddableRole,
} from '@/lib/account/add-member';
import {
  memberEmailProblem,
  memberNameProblem,
  normalizeMemberDetails,
} from '@/lib/account/member-details';
import { toDepartment, type Department } from '@/lib/auth/departments';
import { memberWhatsappRequestPhone } from './member-whatsapp-number';

export interface AddPersonForm {
  fullName: string;
  email: string;
  role: AddableRole;
  /** Only read for a bank guest. */
  bankCode: string;
  /** null = no team. Ignored for a bank guest. */
  teamId: string | null;
  /** Ignored for a bank guest. */
  department: Department;
  password: string;
  /** The typed draft; '' = none. Read for every role. */
  whatsappNumber: string;
}

export interface AddPersonProblems {
  name: 'nameRequired' | 'nameTooLong' | null;
  email: 'emailRequired' | 'emailInvalid' | 'emailTooLong' | null;
  password: 'passwordTooShort' | null;
  bank: 'bankRequired' | null;
  whatsapp: 'whatsappInvalid' | null;
}

/** A fresh form: the dialog opens with this, and closing returns to it. */
export function emptyAddPersonForm(password: string): AddPersonForm {
  return {
    fullName: '',
    email: '',
    role: 'agent',
    bankCode: '',
    teamId: null,
    department: toDepartment(undefined),
    password,
    whatsappNumber: '',
  };
}

/** "Add another person": who they are is cleared (with a new password);
 *  the role, team and department, usually shared by a batch, are kept. */
export function nextAddPersonForm(
  form: AddPersonForm,
  generatePassword: () => string
): AddPersonForm {
  return {
    ...form,
    fullName: '',
    email: '',
    bankCode: '',
    whatsappNumber: '',
    password: generatePassword(),
  };
}

const isGuest = (form: AddPersonForm) => form.role === 'bank_guest';

export function addPersonProblems(form: AddPersonForm): AddPersonProblems {
  const { full_name, email } = normalizeMemberDetails({
    full_name: form.fullName,
    email: form.email,
  });
  const name = memberNameProblem(full_name);
  const emailProblem = memberEmailProblem(email);
  return {
    name: name === 'nameRequired' || name === 'nameTooLong' ? name : null,
    email:
      emailProblem === 'emailRequired' ||
      emailProblem === 'emailInvalid' ||
      emailProblem === 'emailTooLong'
        ? emailProblem
        : null,
    // Not trimmed: the server takes the password exactly as typed.
    password:
      form.password.length < MIN_PASSWORD_LENGTH ? 'passwordTooShort' : null,
    bank: isGuest(form) && !form.bankCode.trim() ? 'bankRequired' : null,
    whatsapp: memberWhatsappRequestPhone(form.whatsappNumber).ok
      ? null
      : 'whatsappInvalid',
  };
}

export function canSubmitAddPerson(form: AddPersonForm): boolean {
  const p = addPersonProblems(form);
  return !p.name && !p.email && !p.password && !p.bank && !p.whatsapp;
}

export interface AddPersonBody {
  email: string;
  role: AddableRole;
  full_name: string;
  password: string;
  /** The route reads `bankCode` (not `bank_code`). */
  bankCode?: string;
}

/** The one POST /api/account/members body. The name and password are
 *  always sent: an existing login ignores them, a new one needs both. */
export function addPersonBody(form: AddPersonForm): AddPersonBody {
  const { full_name, email } = normalizeMemberDetails({
    full_name: form.fullName,
    email: form.email,
  });
  return {
    email,
    role: form.role,
    full_name,
    password: form.password,
    ...(isGuest(form) ? { bankCode: form.bankCode.trim() } : {}),
  };
}

/** The 409 for an address whose login this admin may not add: the dialog
 *  then offers an invitation link instead. */
export function isEmailHasLogin(status: number, error: unknown): boolean {
  return status === 409 && error === EMAIL_HAS_LOGIN;
}

/**
 * Whether the add made a new login, so there is a password to hand over.
 * Only an explicit `created: true`: an answer without it shows no
 * password, because an existing login keeps the one it had and the one
 * typed here was ignored.
 */
export function wasLoginCreated(payload: unknown): boolean {
  return (payload as { created?: unknown } | null)?.created === true;
}

/**
 * The name the result step shows. A new login has the name just typed;
 * an existing one keeps its own, so the typed name is never shown for it.
 */
export function addedPersonName(
  created: boolean,
  member: { full_name?: string | null; email?: string | null },
  typed: { full_name: string; email: string }
): string {
  const own = (member.full_name ?? '').trim();
  if (own) return own;
  return created ? typed.full_name : member.email || typed.email;
}

export interface LoginDetails {
  signInUrl: string;
  email: string;
  password: string;
}

export interface LoginDetailsLabels {
  signInPage: string;
  email: string;
  password: string;
}

/** The three lines "Copy login details" puts on the clipboard. */
export function loginDetailsText(
  details: LoginDetails,
  labels: LoginDetailsLabels
): string {
  return [
    `${labels.signInPage}: ${details.signInUrl}`,
    `${labels.email}: ${details.email}`,
    `${labels.password}: ${details.password}`,
  ].join('\n');
}

export interface FollowUpsNeeded {
  department: boolean;
  team: boolean;
  /** A non-blank valid number, for every role. */
  whatsapp: boolean;
}

/** A bank guest has no department or team (the default department needs
 *  no save); the number applies to every role. */
export function followUpsNeeded(form: AddPersonForm): FollowUpsNeeded {
  const sent = memberWhatsappRequestPhone(form.whatsappNumber);
  const whatsapp = sent.ok && sent.phone !== null;
  if (isGuest(form)) return { department: false, team: false, whatsapp };
  return {
    department: form.department !== toDepartment(undefined),
    team: form.teamId !== null,
    whatsapp,
  };
}

export interface TeamOption {
  id: string;
  name: string;
  member_ids: string[];
}

const isStringArray = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every((x) => typeof x === 'string');

/** GET /api/account/teams's answer, or null when it is not one. */
export function parseTeams(payload: unknown): TeamOption[] | null {
  const teams = (payload as { teams?: unknown } | null)?.teams;
  if (!Array.isArray(teams)) return null;
  const out: TeamOption[] = [];
  for (const t of teams as Record<string, unknown>[]) {
    if (
      !t ||
      typeof t.id !== 'string' ||
      typeof t.name !== 'string' ||
      !isStringArray(t.member_ids)
    ) {
      return null;
    }
    out.push({ id: t.id, name: t.name, member_ids: t.member_ids });
  }
  return out;
}

export interface TeamMembershipPatch {
  member_ids: string[];
  expected_member_ids: string[];
}

/** The Teams screen's save with one person added. `expected_member_ids`
 *  makes the server refuse (409 members_changed) rather than undo a
 *  colleague's change made meanwhile. Null when they are already in. */
export function teamMembershipPatch(
  team: Pick<TeamOption, 'member_ids'>,
  userId: string
): TeamMembershipPatch | null {
  if (team.member_ids.includes(userId)) return null;
  return {
    member_ids: [...team.member_ids, userId],
    expected_member_ids: [...team.member_ids],
  };
}

// ---- follow-ups -------------------------------------------------------

export type FollowUpStatus = 'notNeeded' | 'done' | 'failed';

export interface FollowUpResults {
  department: FollowUpStatus;
  team: FollowUpStatus;
  whatsapp: FollowUpStatus;
  /** The team's name as last read, for "Added to team …". */
  teamName: string | null;
  /** True when a team's members were saved: other screens' caches of
   *  teams are stale. */
  teamChanged: boolean;
}

interface FetchAnswer {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}

export type FetchLike = (
  url: string,
  init?: RequestInit
) => Promise<FetchAnswer>;

const jsonBody = (body: unknown): RequestInit => ({
  method: 'PATCH',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const putBody = (body: unknown): RequestInit => ({
  ...jsonBody(body),
  method: 'PUT',
});

async function setDepartment(
  fetcher: FetchLike,
  userId: string,
  department: Department
): Promise<FollowUpStatus> {
  try {
    const res = await fetcher(
      `/api/account/members/${encodeURIComponent(userId)}`,
      jsonBody({ department })
    );
    return res.ok ? 'done' : 'failed';
  } catch {
    return 'failed';
  }
}

async function addToTeam(
  fetcher: FetchLike,
  teamId: string,
  userId: string
): Promise<Pick<FollowUpResults, 'team' | 'teamName' | 'teamChanged'>> {
  let teamName: string | null = null;
  try {
    // Two tries: a 409 members_changed means a colleague saved the team
    // between our read and our write; read it again and retry once.
    for (let attempt = 0; attempt < 2; attempt++) {
      const list = await fetcher('/api/account/teams', { cache: 'no-store' });
      const teams = list.ok ? parseTeams(await list.json()) : null;
      const team = teams?.find((t) => t.id === teamId);
      if (!team) return { team: 'failed', teamName, teamChanged: false };
      teamName = team.name;

      const patch = teamMembershipPatch(team, userId);
      if (!patch) return { team: 'done', teamName, teamChanged: false };

      const res = await fetcher(
        `/api/account/teams/${encodeURIComponent(teamId)}`,
        jsonBody(patch)
      );
      if (res.ok) return { team: 'done', teamName, teamChanged: true };
      if (res.status !== 409) break;
      const body = (await res.json().catch(() => null)) as {
        code?: unknown;
      } | null;
      if (body?.code !== 'members_changed') break;
    }
  } catch {
    // Offline or a broken answer: reported as failed below.
  }
  return { team: 'failed', teamName, teamChanged: false };
}

async function setWhatsappNumber(
  fetcher: FetchLike,
  userId: string,
  draft: string
): Promise<FollowUpStatus> {
  const sent = memberWhatsappRequestPhone(draft);
  if (!sent.ok) return 'failed';
  try {
    const res = await fetcher(
      `/api/account/members/${encodeURIComponent(userId)}/whatsapp-number`,
      putBody({ phone: sent.phone })
    );
    return res.ok ? 'done' : 'failed';
  } catch {
    return 'failed';
  }
}

/** Runs the needed follow-ups one after another; never throws. */
export async function runAddPersonFollowUps(
  fetcher: FetchLike,
  form: AddPersonForm,
  userId: string
): Promise<FollowUpResults> {
  const needed = followUpsNeeded(form);
  const department: FollowUpStatus = needed.department
    ? await setDepartment(fetcher, userId, form.department)
    : 'notNeeded';
  const team =
    needed.team && form.teamId
      ? await addToTeam(fetcher, form.teamId, userId)
      : { team: 'notNeeded' as const, teamName: null, teamChanged: false };
  const whatsapp: FollowUpStatus = needed.whatsapp
    ? await setWhatsappNumber(fetcher, userId, form.whatsappNumber)
    : 'notNeeded';
  return { department, ...team, whatsapp };
}
