/**
 * Browser calls of the case desk screen (`/api/desk/*`, migration 220).
 * Every call answers `{ ok: true, data }` or `{ ok: false, code, error }`
 * so the screen can show the server's wording and branch on the code.
 */
import type { DocType } from '@/lib/desk/doc-types';
import type {
  CaseLookup,
  DeskBank,
  DeskWorklist,
  ItemResult,
  ItemTags,
  MyItem,
  QueueItem,
} from '@/lib/desk/store';
import type { BankCover, LeaveRange } from '@/lib/desk/cover';
import type {
  ApplicationChecklist,
  CompanyOverview,
} from '@/lib/desk/shared-docs';
import {
  TRAY_PAGE,
  type DeskSettings,
  type TrayPage,
  type TrayState,
} from '@/lib/desk/tray';
import type { TraySuggestion } from '@/lib/desk/suggest';
import type { SuggestionAgreement } from '@/lib/desk/suggestion-agreement';
import type { LeadOverviewRow, ReadyCheck } from '@/lib/desk/ready';
import type {
  JudgeMode,
  JudgePrecisionRow,
  JudgeSettings,
  ShownJudgment,
} from '@/lib/desk/judge';

/** One case's Ready check, as /api/desk/companies/[id]/ready answers. */
export interface CaseReadiness {
  caseId: string;
  bankCode: string;
  check: ReadyCheck;
}

export interface DeskGate {
  buildRequiresReady: boolean;
  updatedAt: string | null;
}
import type {
  DeskCompany,
  DeskCompanyContact,
  DeskContactRole,
} from '@/lib/desk/companies';

export interface DigestSettings {
  enabled: boolean;
  templateName: string | null;
  language: string;
  sendHour: number;
  gapDays: number;
  /** The stored version this was read at; null when nothing is stored. */
  updatedAt: string | null;
}

export type DeskAnswer<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string | null; error: string };

async function call<T>(
  url: string,
  init: RequestInit | undefined,
  pick: (body: Record<string, unknown>) => T
): Promise<DeskAnswer<T>> {
  try {
    const res = await fetch(url, init);
    const body = (await res.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    if (!res.ok)
      return {
        ok: false,
        status: res.status,
        code: typeof body.code === 'string' ? body.code : null,
        error:
          typeof body.error === 'string' ? body.error : 'Something went wrong',
      };
    return { ok: true, data: pick(body) };
  } catch {
    return { ok: false, status: 0, code: null, error: 'Network error' };
  }
}

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

export const deskApi = {
  banks: () => call('/api/desk/banks', undefined, (b) => b.banks as DeskBank[]),
  setBankCode: (bankCode: string, shortCode: string) =>
    call(
      `/api/desk/banks/${encodeURIComponent(bankCode)}`,
      json('PUT', { shortCode }),
      () => true
    ),
  submit: (form: FormData) =>
    call(
      '/api/desk/intake',
      { method: 'POST', body: form },
      (b) => b.item as ItemResult
    ),
  mine: () => call('/api/desk/intake', undefined, (b) => b.items as MyItem[]),
  queue: () =>
    call('/api/desk/queue', undefined, (b) => b.items as QueueItem[]),
  overview: () =>
    call('/api/desk/overview', undefined, (b) => b.banks as LeadOverviewRow[]),
  lookup: (ref: string) =>
    call(
      `/api/desk/lookup?ref=${encodeURIComponent(ref)}`,
      undefined,
      (b) => b.case as CaseLookup | null
    ),
  docTypes: () =>
    call('/api/desk/doc-types', undefined, (b) => b.types as DocType[]),
  file: (
    itemId: string,
    body: {
      caseId: string;
      kind: 'pending_doc' | 'info';
      docKey: string | null;
    }
  ) =>
    call(
      `/api/desk/intake/${encodeURIComponent(itemId)}/file`,
      json('POST', body),
      (b) => b.item as ItemResult
    ),
  newCase: (
    itemId: string,
    body: {
      tradeLicence: string;
      legalName: string;
      bankCode: string;
      product: string;
      contactId: string;
    }
  ) =>
    call(
      `/api/desk/intake/${encodeURIComponent(itemId)}/new-case`,
      json('POST', body),
      (b) => b.item as ItemResult
    ),
  reject: (itemId: string, reason: string) =>
    call(
      `/api/desk/intake/${encodeURIComponent(itemId)}/reject`,
      json('POST', { reason }),
      (b) => b.item as ItemResult
    ),
  // Company contacts (migration 229)
  companies: (q: string) =>
    call(
      `/api/desk/companies?q=${encodeURIComponent(q)}`,
      undefined,
      (b) => b.companies as DeskCompany[]
    ),
  companyContacts: (customerId: string) =>
    call(
      `/api/desk/companies/${encodeURIComponent(customerId)}/contacts`,
      undefined,
      (b) => b.contacts as DeskCompanyContact[]
    ),
  setCompanyContact: (
    customerId: string,
    contactId: string,
    role: DeskContactRole,
    authorised: boolean
  ) =>
    call(
      `/api/desk/companies/${encodeURIComponent(customerId)}/contacts/${encodeURIComponent(contactId)}`,
      json('PUT', { role, authorised }),
      (b) => b.created === true
    ),
  removeCompanyContact: (customerId: string, contactId: string) =>
    call(
      `/api/desk/companies/${encodeURIComponent(customerId)}/contacts/${encodeURIComponent(contactId)}`,
      { method: 'DELETE' },
      (b) => b.removed === true
    ),
  // Worklist and suggestion (migration 235)
  worklist: () =>
    call('/api/desk/worklist', undefined, (b) => b.desk as DeskWorklist),
  suggest: (trayId: string) =>
    call(
      `/api/desk/tray/${encodeURIComponent(trayId)}/suggest`,
      { method: 'POST' },
      (b) => b.suggestion as TraySuggestion
    ),
  // Suggestion agreement, last 7 days; owners and admins (migration 358)
  suggestionAgreement: () =>
    call(
      '/api/desk/suggestion-agreement',
      undefined,
      (b) => b.agreement as SuggestionAgreement
    ),
  // The Ready check and its gate (migration 366)
  readiness: (customerId: string) =>
    call(
      `/api/desk/companies/${encodeURIComponent(customerId)}/ready`,
      undefined,
      (b) => b.cases as CaseReadiness[]
    ),
  // 376: ask the case file reviewer for a fresh draft
  requestReview: (caseId: string) =>
    call(
      `/api/desk/cases/${encodeURIComponent(caseId)}/review`,
      { method: 'POST' },
      (b) => b.queued === true
    ),
  gate: () => call('/api/desk/gate', undefined, (b) => b.gate as DeskGate),
  setGate: (on: boolean) =>
    call('/api/desk/gate', json('PUT', { on }), (b) => b.gate as DeskGate),
  // Jev on uploads (migration 367)
  judge: () =>
    call('/api/desk/judge', undefined, (b) => b.settings as JudgeSettings),
  judgePrecision: () =>
    call(
      '/api/desk/judge/precision',
      undefined,
      (b) => b.precision as { since: string; rows: JudgePrecisionRow[] }
    ),
  setJudge: (enabled: boolean, strongTarget: number) =>
    call(
      '/api/desk/judge',
      json('PUT', { enabled, strongTarget }),
      (b) => b.settings as JudgeSettings
    ),
  setJudgeBank: (bankCode: string, mode: JudgeMode) =>
    call(
      `/api/desk/judge/banks/${encodeURIComponent(bankCode)}`,
      json('PUT', { mode }),
      (b) => b.settings as JudgeSettings
    ),
  setJudgeThreshold: (
    questionId: string,
    strong: number | null,
    possible: number | null
  ) =>
    call(
      `/api/desk/judge/thresholds/${encodeURIComponent(questionId)}`,
      json('PUT', { strong, possible }),
      (b) => b.settings as JudgeSettings
    ),
  // Jev's shown answers on one waiting upload (migration 373)
  shownJudgments: (itemId: string) =>
    call(
      `/api/desk/intake/${encodeURIComponent(itemId)}/judgments`,
      undefined,
      (b) => b.judgments as ShownJudgment[]
    ),
  // Reminder digest (migration 234)
  digest: () =>
    call('/api/desk/digest', undefined, (b) => b.settings as DigestSettings),
  /** Answers the version saved; 409 SETTINGS_CHANGED over another (316). */
  saveDigest: ({ updatedAt, ...body }: DigestSettings) =>
    call(
      '/api/desk/digest',
      json('PUT', { ...body, expectedUpdatedAt: updatedAt }),
      (b) => (b.updatedAt as string | undefined) ?? null
    ),
  // Cover and leave (migration 232)
  cover: () =>
    call('/api/desk/cover', undefined, (b) => b.banks as BankCover[]),
  setBankRole: (
    bankCode: string,
    role: 'primary' | 'second',
    userId: string | null
  ) =>
    call(
      `/api/desk/cover/${encodeURIComponent(bankCode)}`,
      json('PUT', { role, userId }),
      () => true
    ),
  addLeave: (body: { userId: string; firstDay: string; lastDay: string }) =>
    call('/api/desk/leave', json('POST', body), () => true),
  removeLeave: (id: string) =>
    call(
      `/api/desk/leave/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
      () => true
    ),
  // One's own leave (migration 347)
  myLeave: () =>
    call('/api/desk/leave', undefined, (b) => b.leave as LeaveRange[]),
  changeLeave: (id: string, body: { firstDay: string; lastDay: string }) =>
    call(
      `/api/desk/leave/${encodeURIComponent(id)}`,
      json('PATCH', body),
      (b) => b.changed === true
    ),
  // Shared documents and reuse consent (migration 231)
  companyOverview: (customerId: string) =>
    call(
      `/api/desk/companies/${encodeURIComponent(customerId)}/overview`,
      undefined,
      (b) => b.overview as CompanyOverview
    ),
  checklist: (customerId: string) =>
    call(
      `/api/desk/companies/${encodeURIComponent(customerId)}/checklist`,
      undefined,
      (b) => b.checklist as ApplicationChecklist
    ),
  grantConsent: (customerId: string, bankCode: string, evidence: string) =>
    call(
      `/api/desk/companies/${encodeURIComponent(customerId)}/consents/${encodeURIComponent(bankCode)}`,
      json('PUT', { evidence }),
      () => true
    ),
  revokeConsent: (customerId: string, bankCode: string, reason: string) =>
    call(
      `/api/desk/companies/${encodeURIComponent(customerId)}/consents/${encodeURIComponent(bankCode)}`,
      json('DELETE', { reason }),
      () => true
    ),
  linkDocument: (fileId: string, caseId: string) =>
    call(
      `/api/desk/files/${encodeURIComponent(fileId)}/link`,
      json('POST', { caseId }),
      (b) => ({
        created: b.created === true,
      })
    ),
  // WhatsApp routing and the tray (migration 230)
  tray: (
    state: TrayState = 'open',
    limit: number = TRAY_PAGE,
    q: string | null = null
  ) =>
    call(
      `/api/desk/tray?state=${state}&limit=${limit}` +
        (q === null ? '' : `&q=${encodeURIComponent(q)}`),
      undefined,
      (b) => b as unknown as TrayPage
    ),
  trayFile: (trayId: string, caseId: string, confirmCompany: string | null) =>
    call(
      `/api/desk/tray/${encodeURIComponent(trayId)}/file`,
      json('POST', { caseId, confirmCompany }),
      (b) => ({
        waiting: b.outcome === 'waiting',
        caseNumber: (b.caseNumber as string | null) ?? null,
      })
    ),
  trayDismiss: (trayId: string, reason: string) =>
    call(
      `/api/desk/tray/${encodeURIComponent(trayId)}/dismiss`,
      json('POST', { reason }),
      () => true
    ),
  settings: () =>
    call('/api/desk/settings', undefined, (b) => ({
      settings: b.settings as DeskSettings,
      numbers: b.numbers as { id: string; label: string }[],
    })),
  saveSettings: (body: {
    routingEnabled: boolean;
    deskChannelIds: string[];
    escalateMinutes: number;
    expectedUpdatedAt: string | null;
  }) =>
    call(
      '/api/desk/settings',
      json('PUT', body),
      (b) => (b.updatedAt as string | undefined) ?? null
    ),
  setDuty: (userId: string | null) =>
    call('/api/desk/duty', json('PUT', { userId }), () => true),
  retag: (itemId: string, tags: ItemTags) =>
    call(
      `/api/desk/intake/${encodeURIComponent(itemId)}/retag`,
      json('POST', tags),
      (b) => b.item as ItemResult
    ),
};
