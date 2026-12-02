// ============================================================
// POST /api/v1/conversations/{id}/assign: the body, read without I/O.
//
//   { assigned_to: <auth user id> | null, expected_assigned_to?: … }
//
// `expected_assigned_to` is the inbox's compare-and-set
// (lib/inbox/assign.ts): when given, the change lands only on a chat
// still assigned to it, so a client acting on an old read cannot undo
// someone's handover. Leave it out to assign whatever the chat holds.
// ============================================================

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The roles that work chats: the ones a chat can go to (tasks' holders). */
export const CHAT_HOLDER_ROLES = [
  'owner',
  'admin',
  'team_leader',
  'agent',
] as const;

export interface AssignRequest {
  assignedTo: string | null;
  /** undefined: no compare-and-set. */
  expected?: string | null;
}

export type ParsedAssign =
  { ok: true; request: AssignRequest } | { ok: false; message: string };

export function parseAssign(body: unknown): ParsedAssign {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return { ok: false, message: 'The body must be a JSON object' };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter(
    (k) => k !== 'assigned_to' && k !== 'expected_assigned_to'
  );
  if (unknown.length)
    return { ok: false, message: `Unknown field '${unknown[0]}'` };
  if (!('assigned_to' in b))
    return {
      ok: false,
      message: "'assigned_to' is required: a user id, or null to unassign",
    };
  const read = (v: unknown) =>
    v === null ? null : typeof v === 'string' && UUID.test(v) ? v : undefined;
  const assignedTo = read(b.assigned_to);
  if (assignedTo === undefined)
    return { ok: false, message: "'assigned_to' must be a user id or null" };
  const request: AssignRequest = { assignedTo };
  if ('expected_assigned_to' in b) {
    const expected = read(b.expected_assigned_to);
    if (expected === undefined)
      return {
        ok: false,
        message: "'expected_assigned_to' must be a user id or null",
      };
    request.expected = expected;
  }
  return { ok: true, request };
}
