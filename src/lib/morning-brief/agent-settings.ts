/**
 * What the morning brief may do by itself (458), as Settings → Staff
 * alerts edits it. The bounds mirror 458's CHECKs: change both.
 */
export interface AgentSettings {
  reply_approve: boolean;
  reply_cap: number;
  internal_work: boolean;
  internal_cap: number;
  holding_reply: boolean;
  holding_minutes: number;
  holding_cap: number;
  holding_text: string | null;
}

export const AGENT_BOUNDS = {
  reply_cap: [1, 100],
  internal_cap: [1, 300],
  holding_minutes: [15, 240],
  holding_cap: [1, 1000],
} as const;

export const HOLDING_TEXT_MAX = 500;

export type AgentField = keyof typeof AGENT_BOUNDS | 'holding_text';

/** The fields that 458 would refuse, in a fixed order. */
export function invalidAgentFields(s: AgentSettings): AgentField[] {
  const out: AgentField[] = [];
  for (const key of Object.keys(
    AGENT_BOUNDS
  ) as (keyof typeof AGENT_BOUNDS)[]) {
    const [min, max] = AGENT_BOUNDS[key];
    const v = s[key];
    if (!Number.isInteger(v) || v < min || v > max) out.push(key);
  }
  if ((s.holding_text ?? '').trim().length > HOLDING_TEXT_MAX)
    out.push('holding_text');
  return out;
}

/** The arguments of morning_brief_agent_settings_save. */
export function agentSaveArgs(s: AgentSettings) {
  return {
    p_reply_approve: s.reply_approve,
    p_reply_cap: s.reply_cap,
    p_internal_work: s.internal_work,
    p_internal_cap: s.internal_cap,
    p_holding_reply: s.holding_reply,
    p_holding_minutes: s.holding_minutes,
    p_holding_cap: s.holding_cap,
    p_holding_text: (s.holding_text ?? '').trim() || null,
  };
}
