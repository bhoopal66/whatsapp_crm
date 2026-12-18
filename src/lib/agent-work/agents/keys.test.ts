import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import {
  AGENT_KEYS,
  CASE_AGENT_KEYS,
  FLOW_FAILURE_MIN,
  FLOW_LOOKBACK_DAYS,
  LIVE_WITHDRAWAL_STATES,
  MAX_OPEN_PER_CASE,
  MEETING_LOOKBACK_DAYS,
  OPEN_PROPOSAL_STATUSES,
  RECORD_AGENT_KEYS,
  SLA_RISK_SHARE,
  SUMMARY_MIN_MESSAGES,
  SUMMARY_RETRY_HOURS,
  isAgentKey,
  switchesFromRows,
} from './keys';
import { MEETING_ITEMS_MAX } from '../tools/tools';
import { PROPOSAL_STATUSES } from '../view';

const read = (f: string) =>
  readFileSync(join(process.cwd(), 'supabase/migrations', f), 'utf8');
const SQL_436 = read('436_deal_room_summary_agent.sql');
const SQL_452 = read('452_meeting_flow_agents.sql');
const SQL_434 = read('434_case_live_withdrawals.sql');
const SQL_429 = read('429_case_withdrawal_agents.sql');

const quoted = (s: string) => [...s.matchAll(/'([^']*)'/g)].map((m) => m[1]);

describe('AGENT_KEYS', () => {
  it("equals 452's agent_keys(), in order", () => {
    const fn =
      /FUNCTION public\.agent_keys\(\)[\s\S]*?ARRAY\[([\s\S]*?)\]::text\[\]/.exec(
        SQL_452
      );
    expect(fn, 'agent_keys() not found in 452').not.toBeNull();
    expect([...AGENT_KEYS]).toEqual(quoted(fn![1]));
  });

  it("equals agent_settings_agent_check's list", () => {
    const check =
      /CONSTRAINT agent_settings_agent_check CHECK \(agent IN \(([^)]*)\)\)/.exec(
        SQL_452
      );
    expect(check, 'agent_settings_agent_check not found').not.toBeNull();
    expect([...AGENT_KEYS]).toEqual(quoted(check![1]));
  });

  it('is the case agents plus the record agents, each run by its own code', () => {
    expect([...CASE_AGENT_KEYS, ...RECORD_AGENT_KEYS].sort()).toEqual([
      ...AGENT_KEYS,
    ]);
    // The record agents run in this order, after the case agents.
    expect([...RECORD_AGENT_KEYS]).toEqual([
      'deal_room_summary',
      'meeting_tasks',
      'flow_failures',
    ]);
  });

  it('is a key only for a listed agent', () => {
    expect(isAgentKey('missing_docs')).toBe(true);
    expect(isAgentKey('sla_risk')).toBe(true);
    expect(isAgentKey('bank_pack')).toBe(true);
    expect(isAgentKey('deal_room_summary')).toBe(true);
    expect(isAgentKey('meeting_tasks')).toBe(true);
    expect(isAgentKey('flow_failures')).toBe(true);
    expect(isAgentKey('case_agent')).toBe(false);
    expect(isAgentKey(undefined)).toBe(false);
  });
});

describe('the numbers', () => {
  it('are the product owner’s', () => {
    expect(MAX_OPEN_PER_CASE).toBe(3);
    expect(SLA_RISK_SHARE).toBe(0.25);
    expect(SUMMARY_MIN_MESSAGES).toBe(20);
    expect(SUMMARY_RETRY_HOURS).toBe(24);
  });

  it("restate 436's retry window for a decided room summary", () => {
    const fn =
      /FUNCTION public\.agent_deal_room_summary_rooms[\s\S]*?\$\$;/.exec(
        SQL_436
      )?.[0];
    expect(fn, 'agent_deal_room_summary_rooms not found').toBeTruthy();
    const windows = [
      ...fn!.matchAll(
        /p\.status IN \(([^)]*)\)\s*AND CASE p\.status WHEN 'expired' THEN p\.expires_at\s*ELSE coalesce\(p\.executed_at, p\.decided_at\) END\s*> p_now - interval '(\d+) hours'/g
      ),
    ];
    expect(windows).toHaveLength(1);
    expect(quoted(windows[0][1])).toEqual(['rejected', 'failed', 'expired']);
    expect(Number(windows[0][2])).toBe(SUMMARY_RETRY_HOURS);
    // The open statuses hide a room whatever their age.
    expect(fn).toContain(
      `p.status IN (${OPEN_PROPOSAL_STATUSES.map((x) => `'${x}'`).join(', ')})`
    );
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

describe("phase 4a's numbers (452)", () => {
  const fnOf = (name: string) =>
    new RegExp(`FUNCTION public\\.${name}\\([\\s\\S]*?\\$\\$;`).exec(
      SQL_452
    )?.[0] ?? '';

  it('are the product owner’s', () => {
    expect(MEETING_LOOKBACK_DAYS).toBe(7);
    expect(FLOW_LOOKBACK_DAYS).toBe(7);
    expect(FLOW_FAILURE_MIN).toBe(1);
    expect(MEETING_ITEMS_MAX).toBe(10);
  });

  it("restate agent_meeting_task_items' window and item cap", () => {
    const fn = fnOf('agent_meeting_task_items');
    expect(fn, 'agent_meeting_task_items not found').not.toBe('');
    expect(fn).toContain(
      `s.ended_at > p_now - interval '${MEETING_LOOKBACK_DAYS} days'`
    );
    expect(fn).toContain(
      `generate_series(0, least(x.item_count, ${MEETING_ITEMS_MAX}) - 1)`
    );
    // Ever proposed, whatever its status, by this agent on this session.
    expect(fn).toContain("p.agent = 'meeting_tasks'");
    expect(fn).toContain("p.concept = 'notetaker_session'");
    expect(fn).not.toContain('p.status');
  });

  it("restate agent_flow_failure_flows' window and open statuses", () => {
    const fn = fnOf('agent_flow_failure_flows');
    expect(fn, 'agent_flow_failure_flows not found').not.toBe('');
    expect(fn).toContain(
      `greatest(p_now - interval '${FLOW_LOOKBACK_DAYS} days',`
    );
    expect(fn).toContain("p.agent = 'flow_failures'");
    expect(fn).toContain("p.concept = 'flow'");
    expect(fn).toContain(
      `p.status IN (${OPEN_PROPOSAL_STATUSES.map((x) => `'${x}'`).join(', ')})`
    );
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
  it('names the minimum as an ICU {count}, in every language', () => {
    for (const lang of ['en', 'ar', 'ko']) {
      const msgs = JSON.parse(
        readFileSync(join(process.cwd(), `messages/${lang}.json`), 'utf8')
      );
      const hint: string = msgs.AgentTools.agents.deal_room_summary.hint;
      expect(hint, lang).toContain('{count}');
      // No second, hard-coded copy of the number.
      expect(hint, lang).not.toContain(String(SUMMARY_MIN_MESSAGES));
    }
  });
});

describe('switchesFromRows', () => {
  it('has every agent on with no row', () => {
    const allOn = {
      bank_pack: true,
      deal_room_summary: true,
      flow_failures: true,
      meeting_tasks: true,
      missing_docs: true,
      sla_risk: true,
    };
    expect(switchesFromRows(null)).toEqual(allOn);
    expect(switchesFromRows([])).toEqual(allOn);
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
      flow_failures: true,
      meeting_tasks: true,
      missing_docs: true,
      sla_risk: false,
    });
  });
});
