import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  AGENT_KEYS,
  LIVE_WITHDRAWAL_STATES,
  MAX_OPEN_PER_CASE,
  OPEN_PROPOSAL_STATUSES,
  SLA_RISK_SHARE,
  SUMMARY_MIN_MESSAGES,
  isAgentKey,
  switchesFromRows,
} from './keys';
import { PROPOSAL_STATUSES } from '../view';

const read = (f: string) =>
  readFileSync(join(process.cwd(), 'supabase/migrations', f), 'utf8');
const SQL_435 = read('435_deal_room_summary_agent.sql');
const SQL_434 = read('434_case_live_withdrawals.sql');
const SQL_429 = read('429_case_withdrawal_agents.sql');

const quoted = (s: string) => [...s.matchAll(/'([^']*)'/g)].map((m) => m[1]);

describe('AGENT_KEYS', () => {
  it("equals 435's agent_keys(), in order", () => {
    const fn =
      /FUNCTION public\.agent_keys\(\)[\s\S]*?ARRAY\[([\s\S]*?)\]::text\[\]/.exec(
        SQL_435
      );
    expect(fn, 'agent_keys() not found in 435').not.toBeNull();
    expect([...AGENT_KEYS]).toEqual(quoted(fn![1]));
  });

  it("equals agent_settings_agent_check's list", () => {
    const check =
      /CONSTRAINT agent_settings_agent_check CHECK \(agent IN \(([^)]*)\)\)/.exec(
        SQL_435
      );
    expect(check, 'agent_settings_agent_check not found').not.toBeNull();
    expect([...AGENT_KEYS]).toEqual(quoted(check![1]));
  });

  it('is a key only for a listed agent', () => {
    expect(isAgentKey('missing_docs')).toBe(true);
    expect(isAgentKey('sla_risk')).toBe(true);
    expect(isAgentKey('bank_pack')).toBe(true);
    expect(isAgentKey('deal_room_summary')).toBe(true);
    expect(isAgentKey('case_agent')).toBe(false);
    expect(isAgentKey(undefined)).toBe(false);
  });
});

describe('the numbers', () => {
  it('are the product owner’s', () => {
    expect(MAX_OPEN_PER_CASE).toBe(3);
    expect(SLA_RISK_SHARE).toBe(0.25);
    expect(SUMMARY_MIN_MESSAGES).toBe(20);
  });

  it('counts as open exactly the unsettled statuses', () => {
    for (const s of OPEN_PROPOSAL_STATUSES)
      expect(PROPOSAL_STATUSES).toContain(s);
    expect([...OPEN_PROPOSAL_STATUSES]).toEqual([
      'proposed',
      'approved',
      'running',
    ]);
  });
});

describe('LIVE_WITHDRAWAL_STATES', () => {
  it("equals 429's one-live-request index", () => {
    const idx =
      /INDEX IF NOT EXISTS case_withdrawal_requests_one_live[\s\S]*?WHERE state IN \(([^)]*)\)/.exec(
        SQL_429
      );
    expect(idx, 'the one-live index not found in 429').not.toBeNull();
    expect([...LIVE_WITHDRAWAL_STATES]).toEqual(quoted(idx![1]));
  });

  it("equals the states 434's case_live_withdrawals answers", () => {
    const states = /w\.state IN \(([^)]*)\)/.exec(SQL_434);
    expect(states, "434's list of states not found").not.toBeNull();
    expect([...LIVE_WITHDRAWAL_STATES]).toEqual(quoted(states![1]));
  });
});

describe('the sla_risk hint', () => {
  it('names the share as an ICU {percent}, in every language', () => {
    for (const lang of ['en', 'ar', 'ko']) {
      const msgs = JSON.parse(
        readFileSync(join(process.cwd(), `messages/${lang}.json`), 'utf8')
      );
      expect(msgs.AgentTools.agents.sla_risk.hint, lang).toContain('{percent}');
    }
    expect(Math.round(SLA_RISK_SHARE * 100)).toBe(25);
  });
});

describe('the deal_room_summary hint', () => {
  it('names SUMMARY_MIN_MESSAGES, in every language', () => {
    for (const lang of ['en', 'ar', 'ko']) {
      const msgs = JSON.parse(
        readFileSync(join(process.cwd(), `messages/${lang}.json`), 'utf8')
      );
      expect(msgs.AgentTools.agents.deal_room_summary.hint, lang).toContain(
        String(SUMMARY_MIN_MESSAGES)
      );
    }
  });
});

describe('switchesFromRows', () => {
  it('has every agent on with no row', () => {
    expect(switchesFromRows(null)).toEqual({
      bank_pack: true,
      deal_room_summary: true,
      missing_docs: true,
      sla_risk: true,
    });
    expect(switchesFromRows([])).toEqual({
      bank_pack: true,
      deal_room_summary: true,
      missing_docs: true,
      sla_risk: true,
    });
  });

  it('takes a stored switch and ignores unknown or malformed rows', () => {
    expect(
      switchesFromRows([
        { agent: 'sla_risk', enabled: false },
        { agent: 'nope', enabled: false },
        { agent: 'missing_docs', enabled: 'no' },
        { agent: 'bank_pack', enabled: false },
      ])
    ).toEqual({
      bank_pack: false,
      deal_room_summary: true,
      missing_docs: true,
      sla_risk: false,
    });
  });
});
