// ------------------------------------------------------------
// The home page's "Documents expiring soon" card (migration 440): the
// customer documents on open cases the person may read that have expired
// or expire within EXPIRY_WINDOW_DAYS. Pure, apart from the fetch.
// ------------------------------------------------------------

/** How far ahead the card looks. */
export const EXPIRY_WINDOW_DAYS = 30;
/** How many the card lists; the route reads one more to know of others. */
export const EXPIRING_LIMIT = 50;

export interface ExpiringDocument {
  fileId: string;
  caseId: string;
  docKey: string;
  /** The day it expires, `YYYY-MM-DD`. */
  expiresOn: string;
  caseNumber: string | null;
  refNumber: string | null;
  bankCode: string | null;
  contactId: string | null;
  /** The linked contact's name, added by the route. */
  customer: string | null;
}

export interface ExpiringDocuments {
  rows: ExpiringDocument[];
  /** More expiring documents exist than are listed. */
  truncated: boolean;
  /** This install has not applied migration 440: the card stays hidden. */
  unavailable: boolean;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

/** 440's case_documents_expiring rows; a malformed row is dropped. */
export function parseExpiringRows(rows: unknown): ExpiringDocument[] {
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((raw) => {
    const r = (raw ?? {}) as Record<string, unknown>;
    const fileId = str(r.file_id);
    const caseId = str(r.case_id);
    const docKey = str(r.doc_key);
    const expiresOn = str(r.expires_on);
    if (!fileId || !caseId || !docKey || !expiresOn || !DATE.test(expiresOn))
      return [];
    return [
      {
        fileId,
        caseId,
        docKey,
        expiresOn,
        caseNumber: str(r.case_number),
        refNumber: str(r.ref_number),
        bankCode: str(r.bank_code),
        contactId: str(r.contact_id),
        customer: null,
      },
    ];
  });
}

/** The route's answer as the card reads it; anything else is empty. */
export function parseExpiringBody(json: unknown): ExpiringDocuments {
  const b = (json && typeof json === 'object' ? json : {}) as Record<
    string,
    unknown
  >;
  const rows = Array.isArray(b.rows)
    ? (b.rows as Record<string, unknown>[]).flatMap((r) => {
        const [parsed] = parseExpiringRows([
          {
            file_id: r.fileId,
            case_id: r.caseId,
            doc_key: r.docKey,
            expires_on: r.expiresOn,
            case_number: r.caseNumber,
            ref_number: r.refNumber,
            bank_code: r.bankCode,
            contact_id: r.contactId,
          },
        ]);
        return parsed ? [{ ...parsed, customer: str(r.customer) }] : [];
      })
    : [];
  return {
    rows,
    truncated: b.truncated === true,
    unavailable: b.unavailable === true,
  };
}

/** `YYYY-MM-DD` of a local calendar day. */
export function isoDay(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** `YYYY-MM-DD` plus `days` calendar days. */
export function addDays(day: string, days: number): string {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/** Calendar days from `today` to `expiresOn`: negative once expired. */
export function daysUntil(expiresOn: string, today: string): number {
  const at = (s: string) => {
    const [y, m, d] = s.split('-').map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((at(expiresOn) - at(today)) / 86_400_000);
}

/** How urgent a document is, for its chip. */
export function expiryTone(days: number): 'expired' | 'soon' | 'later' {
  if (days < 0) return 'expired';
  return days <= 7 ? 'soon' : 'later';
}

/** The page's loader: GET /api/cases/expiring-documents. */
export async function fetchExpiringDocuments(): Promise<ExpiringDocuments> {
  const res = await fetch('/api/cases/expiring-documents', {
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`expiring documents answered ${res.status}`);
  return parseExpiringBody(await res.json());
}
