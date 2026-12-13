/**
 * The AI Agents screen's sub-tabs (`/agents?tab=<id>`). The sidebar link
 * redirects to Settings → AI Agents (`/settings?tab=ai-<id>`). Pure, so
 * the URL parsing and the landing rule are unit-tested.
 */
export const AGENT_TABS = [
  'overview',
  'assistant',
  'auto-reply',
  'knowledge',
  'answers',
  'brain',
  'safety',
  'playground',
  'usage',
  'agent-tools',
] as const;

export type AgentTab = (typeof AGENT_TABS)[number];

/** Tabs whose controls belong to the AI-config form (the save bar). */
export const FORM_TABS: readonly AgentTab[] = [
  'assistant',
  'auto-reply',
  'knowledge',
  'safety',
];

export function isAgentTab(value: unknown): value is AgentTab {
  return (
    typeof value === 'string' &&
    (AGENT_TABS as readonly string[]).includes(value)
  );
}

/** Tabs only people who can edit AI settings (owner/admin) see. */
export const EDITOR_TABS: readonly AgentTab[] = [
  'brain',
  'usage',
  // Agent work's per-tool trust (428): owners and admins set it.
  'agent-tools',
];

/**
 * The tab to show for a raw `?tab=` value. Unknown, missing or not
 * permitted (an EDITOR_TAB without `canEditAi`) lands on the default:
 * Overview once the AI is configured, else Assistant (setup first).
 */
export function resolveAgentTab(
  raw: string | null | undefined,
  { configured, canEditAi }: { configured: boolean; canEditAi: boolean }
): AgentTab {
  // Older links: the pre-tabs "Setup", and Settings' section id.
  const value =
    raw === 'setup' ? 'assistant' : raw === 'ai-safety' ? 'safety' : raw;
  if (isAgentTab(value) && (canEditAi || !EDITOR_TABS.includes(value))) {
    return value;
  }
  return configured ? 'overview' : 'assistant';
}
