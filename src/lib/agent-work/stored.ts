/**
 * Agent work: what a proposal stores, as pure functions (no I/O), so the
 * agents that propose (`agents/*`) and `proposeCaseAction` agree on the
 * stored arguments and their hash. Re-exported from `proposals.ts`.
 * docs/agents/agent-work.md, migration 428.
 */
import { actionHash } from '@/lib/assist/canonical';
import { parseCaseToolArgs, type CaseToolArgs } from '@/lib/case-assist/tools';
import { redact } from '@/lib/memory/redact';

import type { CaseQueueTool } from './catalogue';

/** 428's agent_proposals_reason_check. */
export const REASON_MAX = 280;

/**
 * The reason as stored: the assistants' redactor (`lib/memory/redact`:
 * ID, card, IBAN, account, passport, OTP, phone, e-mail masked), then
 * clipped to REASON_MAX. Text the redactor refuses is never stored.
 */
export function storedReason(reason: unknown): string | null {
  if (typeof reason !== 'string') return null;
  const r = redact(reason.trim());
  if (!r.ok) return null;
  const clipped = [...r.text].slice(0, REASON_MAX).join('').trim();
  return clipped === '' ? null : clipped;
}

/**
 * The arguments as stored. A note (`case_add_note`'s body, at most
 * CASE_ASSIST_NOTE_MAX characters) and a task's title (`case_task_create`)
 * go through the same redactor as the reason, so the stored text and the
 * hash the person approves are over the redacted text; text the redactor
 * refuses, or that redaction pushes past the parser's limits, is never
 * stored (null). A stage move holds only the case id and two stage names.
 */
export function storedArgs(
  tool: CaseQueueTool,
  args: CaseToolArgs[CaseQueueTool]
): CaseToolArgs[CaseQueueTool] | null {
  if (tool === 'case_add_note' && 'body' in args) {
    const r = redact(args.body);
    if (!r.ok) return null;
    return parseCaseToolArgs(tool, { ...args, body: r.text });
  }
  if (tool === 'case_task_create' && 'title' in args) {
    const r = redact(args.title);
    if (!r.ok) return null;
    return parseCaseToolArgs(tool, { ...args, title: r.text });
  }
  return args;
}

/**
 * The {args, hash} a proposal of `tool` with `raw` would store, or null
 * when the parser or the redactor refuses: what `proposeCaseAction`
 * stores and hashes, so an agent can tell an action it already proposed.
 */
export function storedAction(
  tool: CaseQueueTool,
  raw: unknown
): { args: CaseToolArgs[CaseQueueTool]; hash: string } | null {
  const parsed = parseCaseToolArgs(tool, raw);
  const args = parsed ? storedArgs(tool, parsed) : null;
  return args ? { args, hash: actionHash(tool, args) } : null;
}
