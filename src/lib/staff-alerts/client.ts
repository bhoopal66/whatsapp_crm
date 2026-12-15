/**
 * Browser calls to /api/staff-alerts (owners and admins). Each returns
 * `{ ok: true, data }` or `{ ok: false, status, error }` and never throws:
 * `error` is the route's `{ error }` text (for the test route a
 * STAFF_ALERT_ERRORS code, `no_own_number` or `too_many_tests`), or
 * `network` when the request did not complete (status 0).
 */
import type {
  StaffAlertLogResponse,
  StaffAlertPreviewResponse,
  StaffAlertRuleInput,
  StaffAlertRuleResponse,
  StaffAlertsListResponse,
  StaffAlertTestResponse,
} from './types';

export type StaffAlertApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; error: string; field?: string };

const BASE = '/api/staff-alerts';

async function call<T>(
  url: string,
  init: { method: string; body?: unknown } = { method: 'GET' }
): Promise<StaffAlertApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: init.method,
      cache: 'no-store',
      headers:
        init.body === undefined
          ? undefined
          : { 'content-type': 'application/json' },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    return { ok: false, status: 0, error: 'network' };
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok) {
    const error =
      json && typeof json === 'object' && 'error' in json
        ? String((json as { error: unknown }).error)
        : `HTTP ${res.status}`;
    const field =
      json && typeof json === 'object' && 'field' in json
        ? String((json as { field: unknown }).field)
        : undefined;
    return {
      ok: false,
      status: res.status,
      error,
      ...(field ? { field } : {}),
    };
  }
  return { ok: true, data: json as T };
}

export function listStaffAlerts() {
  return call<StaffAlertsListResponse>(BASE);
}

export function createStaffAlert(input: StaffAlertRuleInput) {
  return call<StaffAlertRuleResponse>(BASE, { method: 'POST', body: input });
}

export function updateStaffAlert(id: string, input: StaffAlertRuleInput) {
  return call<StaffAlertRuleResponse>(`${BASE}/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: input,
  });
}

export function setStaffAlertEnabled(id: string, enabled: boolean) {
  return call<StaffAlertRuleResponse>(`${BASE}/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: { enabled },
  });
}

export function deleteStaffAlert(id: string) {
  return call<{ ok: true }>(`${BASE}/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

/** Everyone the rule covers and their count now; nothing is sent. */
export function previewStaffAlert(input: StaffAlertRuleInput) {
  return call<StaffAlertPreviewResponse>(`${BASE}/preview`, {
    method: 'POST',
    body: input,
  });
}

/** The rule's message to the caller's own personal number. */
export function testStaffAlert(
  input: StaffAlertRuleInput,
  ruleId: string | null
) {
  return call<StaffAlertTestResponse>(`${BASE}/test`, {
    method: 'POST',
    body: ruleId ? { ...input, rule_id: ruleId } : input,
  });
}

/**
 * Today's summaries of the cases in To submit, to whoever has none yet.
 * `running`: it was still sending when it answered.
 */
export function sendToSubmitNow() {
  return call<{ sent: number; failed: number; running?: boolean }>(
    `${BASE}/to-submit`,
    { method: 'POST' }
  );
}

export function staffAlertLog(opts: {
  ruleId?: string | null;
  limit?: number;
}) {
  const q = new URLSearchParams();
  if (opts.ruleId) q.set('rule_id', opts.ruleId);
  if (opts.limit) q.set('limit', String(opts.limit));
  const qs = q.toString();
  return call<StaffAlertLogResponse>(qs ? `${BASE}/log?${qs}` : `${BASE}/log`);
}
