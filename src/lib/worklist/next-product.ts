/**
 * "Ready for a next product" on My worklist (migration 410): customers
 * we already won, whose most recent application was approved at least
 * NEXT_PRODUCT_MIN_DAYS ago and who have nothing open, so an agent
 * offers them another product. Retention before acquisition: the rest
 * of the app (broadcasts, lead assignment) pulls toward new numbers.
 *
 * The rows come from `worklist_next_product_customers` (SECURITY
 * INVOKER: RLS decides), longest-waiting first, and are narrowed with
 * the waiting list's `filterWaitingChats`, keyed on the approved case's
 * agent. A row opens the customer's company chat, or the customer page
 * when there is none. Nothing here sends. Pure apart from
 * `loadNextProductCustomers`, which never throws.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

/** Days after an approval before the customer is offered something new. */
export const NEXT_PRODUCT_MIN_DAYS = 30;
/** The RPC's own cap is 200; the worklist asks for this many. */
export const NEXT_PRODUCT_LIMIT = 100;

const DAY = 86_400_000;

export interface NextProductCustomer {
  contactId: string;
  contactName: string | null;
  contactPhone: string | null;
  /** The company chat to open; null: none the caller can see. */
  conversationId: string | null;
  caseId: string;
  /** Auth user id of the approved case's agent (the filters key on it). */
  assignedAgentId: string | null;
  /** Always false: a case always has an agent. Here for the filter. */
  unassigned: boolean;
  product: string | null;
  bankName: string | null;
  amount: number | null;
  /** ISO time the approved case closed. */
  closedAt: string;
}

type Row = Record<string, unknown>;

const str = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v : null;

/** numeric arrives as a string or a number; anything else is no amount. */
function amountOf(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
}

/** Defensive parse of the RPC's rows; a malformed row is dropped. */
export function parseNextProductCustomers(raw: unknown): NextProductCustomer[] {
  if (!Array.isArray(raw)) return [];
  const out: NextProductCustomer[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    if (!r || typeof r !== 'object') continue;
    const row = r as Row;
    const contactId = str(row.contact_id);
    const caseId = str(row.case_id);
    const closedAt = str(row.closed_at);
    if (!contactId || !caseId || !closedAt) continue;
    if (Number.isNaN(Date.parse(closedAt)) || seen.has(contactId)) continue;
    seen.add(contactId);
    const agent = str(row.case_agent_id);
    out.push({
      contactId,
      contactName: str(row.contact_name),
      contactPhone: str(row.contact_phone),
      conversationId: str(row.conversation_id),
      caseId,
      assignedAgentId: agent,
      unassigned: agent === null,
      product: str(row.product),
      bankName: str(row.bank_name),
      amount: amountOf(row.amount),
      closedAt,
    });
  }
  return out.sort(
    (a, b) =>
      Date.parse(a.closedAt) - Date.parse(b.closedAt) ||
      a.contactId.localeCompare(b.contactId)
  );
}

/**
 * The customers the caller can see; null on any error (a database
 * without migration 410 included), so the section stays hidden. [] is a
 * good, empty read.
 */
export async function loadNextProductCustomers(
  supabase: SupabaseClient,
  limit: number = NEXT_PRODUCT_LIMIT
): Promise<NextProductCustomer[] | null> {
  try {
    const { data, error } = await supabase.rpc(
      'worklist_next_product_customers',
      { p_min_days: NEXT_PRODUCT_MIN_DAYS, p_limit: limit }
    );
    return error ? null : parseNextProductCustomers(data);
  } catch {
    return null;
  }
}

/** The company chat when there is one, else the customer page. */
export function nextProductHref(row: NextProductCustomer): string {
  return row.conversationId
    ? `/inbox?c=${encodeURIComponent(row.conversationId)}`
    : `/contacts/${encodeURIComponent(row.contactId)}`;
}

/** Whole days since the approval at `now`; never negative. */
export function approvedDaysAgo(row: NextProductCustomer, now: number): number {
  return Math.max(0, Math.floor((now - Date.parse(row.closedAt)) / DAY));
}
