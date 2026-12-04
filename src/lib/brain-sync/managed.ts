import type { ManagedSection } from './types';

const SECTIONS: readonly ManagedSection[] = [
  'system_prompt',
  'strict_grounding',
  'handoff_message',
  'escalation_keywords',
  'sensitive_data_reply',
  'escalation_message',
  'partner_banks',
  'knowledge',
  'answers',
  'tests',
];

/**
 * The brain-managed sections out of a `GET /api/ai/brain` body. Anything
 * unexpected (feature off, 403 body, missing `applied`, unknown names)
 * yields no sections, so the UI shows no notice rather than a wrong one.
 */
export function parseManagedSections(body: unknown): ManagedSection[] {
  if (typeof body !== 'object' || body === null) return [];
  const b = body as { enabled?: unknown; applied?: unknown };
  if (b.enabled !== true) return [];
  if (typeof b.applied !== 'object' || b.applied === null) return [];
  const managed = (b.applied as { managed?: unknown }).managed;
  if (!Array.isArray(managed)) return [];
  return managed.filter((s): s is ManagedSection =>
    SECTIONS.includes(s as ManagedSection)
  );
}

/** Whether any of `sections` is among the `managed` ones. */
export function anyManaged(
  sections: readonly ManagedSection[],
  managed: readonly ManagedSection[]
): boolean {
  return sections.some((s) => managed.includes(s));
}
