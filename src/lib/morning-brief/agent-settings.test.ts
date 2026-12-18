import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  AGENT_BOUNDS,
  HOLDING_TEXT_MAX,
  agentSaveArgs,
  invalidAgentFields,
  type AgentSettings,
} from './agent-settings';

const base: AgentSettings = {
  reply_approve: false,
  reply_cap: 20,
  internal_work: false,
  internal_cap: 30,
  holding_reply: false,
  holding_minutes: 60,
  holding_cap: 100,
  holding_text: null,
};

describe('invalidAgentFields', () => {
  it('accepts the defaults', () => {
    expect(invalidAgentFields(base)).toEqual([]);
  });

  it('names each cap outside its bounds', () => {
    expect(
      invalidAgentFields({
        ...base,
        reply_cap: 0,
        internal_cap: 301,
        holding_minutes: 14,
        holding_cap: 1.5,
      })
    ).toEqual(['reply_cap', 'internal_cap', 'holding_minutes', 'holding_cap']);
  });

  it('refuses a holding text over the limit', () => {
    expect(
      invalidAgentFields({
        ...base,
        holding_text: 'x'.repeat(HOLDING_TEXT_MAX + 1),
      })
    ).toEqual(['holding_text']);
  });
});

describe('agentSaveArgs', () => {
  it('sends a blank holding text as NULL (the default text)', () => {
    expect(agentSaveArgs({ ...base, holding_text: '   ' }).p_holding_text).toBe(
      null
    );
    expect(
      agentSaveArgs({ ...base, holding_text: ' Hi ' }).p_holding_text
    ).toBe('Hi');
  });
});

describe('the bounds mirror 458', () => {
  const sql = readFileSync(
    'supabase/migrations/458_morning_brief_agent.sql',
    'utf8'
  );
  it.each(Object.entries(AGENT_BOUNDS))('%s', (key, [min, max]) => {
    expect(sql).toContain(`${key} BETWEEN ${min} AND ${max}`);
  });
  it('holding_text', () => {
    expect(sql).toContain(`BETWEEN 1 AND ${HOLDING_TEXT_MAX})`);
  });
});
