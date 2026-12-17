// The trial's reads and starts, and that its lists match migration 448.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { createFakeDb, type Row } from '@/lib/pbx/__tests__/fake-db';
import { encrypt } from '@/lib/whatsapp/encryption';

import {
  clearWaiting,
  loadTrialOverview,
  previewTrial,
  queueTrial,
  retryFailed,
  saveVerdict,
} from './server';
import {
  CALL_ERRORS,
  TRIAL_MAX_CALLS,
  VERDICTS,
  type TrialStatus,
} from './types';

const ACC = 'acc-1';
const KEY = 'tgp_v1_not_a_real_key_0000';
const trialRow = (call_id: string, over: Row = {}): Row => ({
  call_id,
  account_id: ACC,
  user_id: 'u1',
  status: 'queued',
  error: null,
  lines: null,
  audio_seconds: null,
  speech_cost_usd: '0',
  analysis_cost_usd: '0',
  words_erased_at: null,
  verdict: null,
  created_at: '2026-12-17T08:00:00Z',
  call: {
    started_at: `2026-12-1${call_id.slice(-1)}T08:00:00Z`,
    direction: 'outbound',
    talk_seconds: 90,
    contact: { name: ' Customer ' },
  },
  ...over,
});

function world(rows: Row[] = [], key: string | null = KEY) {
  return createFakeDb(
    {
      call_trial_calls: rows,
      call_trial_settings: key
        ? [
            {
              account_id: ACC,
              api_key_encrypted: encrypt(key),
              key_saved_at: '2026-12-17T08:00:00Z',
            },
          ]
        : [],
      profiles: [
        {
          account_id: ACC,
          user_id: 'u1',
          full_name: 'Amal',
          deactivated_at: null,
        },
        {
          account_id: ACC,
          user_id: 'u2',
          full_name: 'Left Person',
          deactivated_at: '2026-11-01T00:00:00Z',
        },
      ],
    },
    {
      call_trial_volume: () => ({
        data: [
          { user_id: 'u1', calls: '30', seconds: '1800' },
          { user_id: 'u2', calls: 50, seconds: 4000 },
          { user_id: null, calls: 5, seconds: 400 },
        ],
        error: null,
      }),
      call_trial_candidates: (a) => ({
        data: (a.p_users as string[]).flatMap((user_id, i) =>
          Array.from({ length: i + 1 }, (_, n) => ({
            call_id: `${user_id}-c${n}`,
            user_id,
            talk_seconds: 100,
          }))
        ),
        error: null,
      }),
    }
  );
}

describe('loadTrialOverview', () => {
  it('answers the key as saved, never the key, and no words', async () => {
    const w = world([
      trialRow('c1', {
        status: 'done',
        lines: [{ s: 1, a: 0, b: 1, t: 'secret words' }],
        speech_cost_usd: '0.003000',
        agent_score: 7,
        verdict: 'odd',
      }),
      trialRow('c2'),
    ]);
    const got = await loadTrialOverview(w.db, ACC);
    expect(got.key).toEqual({ saved: true, savedAt: '2026-12-17T08:00:00Z' });
    expect(JSON.stringify(got)).not.toContain('secret words');
    expect(JSON.stringify(got)).not.toContain(KEY);
    const asked = w.log.find((l) => l.table === 'call_trial_calls')!.cols!;
    expect(asked).not.toMatch(/\blines\b|insights|coaching/);
    // Newest call first, the cost as a number, an odd verdict as none.
    expect(got.rows.map((r) => r.callId)).toEqual(['c2', 'c1']);
    expect(got.rows[1]).toMatchObject({
      speechUsd: 0.003,
      score: 7,
      verdict: null,
      customer: 'Customer',
    });
  });

  it('counts every recorded call and names the people with some', async () => {
    const got = await loadTrialOverview(
      world([trialRow('c1', { user_id: 'u3' })], null).db,
      ACC
    );
    expect(got.key).toEqual({ saved: false, savedAt: null });
    expect(got.volume).toEqual({
      days: 30,
      minSeconds: 60,
      calls: 85,
      seconds: 6200,
    });
    expect(got.people).toEqual([
      { id: 'u2', name: 'Left Person', calls: 50, seconds: 4000, left: true },
      { id: 'u1', name: 'Amal', calls: 30, seconds: 1800, left: false },
      { id: 'u3', name: '', calls: 0, seconds: 0, left: true },
    ]);
  });

  it('asks for a new key when the saved one cannot be read', async () => {
    const w = world();
    w.tables.call_trial_settings[0].api_key_encrypted = 'not encrypted here';
    expect((await loadTrialOverview(w.db, ACC)).key.saved).toBe(false);
  });
});

describe('a start', () => {
  it('shows what it would take without changing anything', async () => {
    const w = world();
    await expect(previewTrial(w.db, ACC, ['u1', 'u2'], 10)).resolves.toEqual({
      calls: 3,
      seconds: 300,
      perPerson: [
        { id: 'u1', calls: 1, seconds: 100 },
        { id: 'u2', calls: 2, seconds: 200 },
      ],
    });
    expect(w.tables.call_trial_calls).toEqual([]);
    expect(w.log.at(-1)!.payload).toEqual({
      p_account: ACC,
      p_users: ['u1', 'u2'],
      p_each: 10,
      p_min_seconds: 60,
      p_max_seconds: 1200,
    });
  });

  it('puts the calls in line under the name of who pressed it', async () => {
    const w = world();
    const asked: unknown[] = [];
    w.rpcs.call_trial_queue = (a) => {
      asked.push(a);
      return { data: 3, error: null };
    };
    await expect(queueTrial(w.db, ACC, 'me', ['u1', 'u2'], 10)).resolves.toBe(
      3
    );
    expect(asked).toEqual([
      {
        p_account: ACC,
        p_added_by: 'me',
        p_users: ['u1', 'u2'],
        p_each: 10,
        p_min_seconds: 60,
        p_max_seconds: 1200,
        p_most: TRIAL_MAX_CALLS,
      },
    ]);
  });

  it('says when the trial would hold too many', async () => {
    const w = world();
    w.rpcs.call_trial_queue = () => ({ data: -1, error: null });
    await expect(queueTrial(w.db, ACC, 'me', ['u1', 'u2'], 10)).resolves.toBe(
      'full'
    );
  });

  it('fails when the database does', async () => {
    const w = world();
    w.rpcs.call_trial_queue = () => ({
      data: null,
      error: { code: '42883', message: 'x' },
    });
    await expect(queueTrial(w.db, ACC, 'me', ['u1'], 10)).rejects.toMatchObject(
      { code: '42883' }
    );
  });
});

describe('the line', () => {
  it('is cleared of the calls nothing was done for, in this workspace', async () => {
    const w = world([
      trialRow('c1'),
      trialRow('c2', { status: 'transcribed' }),
      trialRow('c3', { account_id: 'other' }),
    ]);
    await expect(clearWaiting(w.db, ACC)).resolves.toBe(1);
    expect(w.tables.call_trial_calls.map((r) => r.call_id)).toEqual([
      'c2',
      'c3',
    ]);
  });

  it('takes failed calls back where they had got to', async () => {
    const failed = (id: string, error: string, over: Row = {}) =>
      trialRow(id, { status: 'failed', attempts: 3, error, ...over });
    const w = world([
      failed('c1', 'timeout'),
      failed('c2', 'bad_answer', { lines: [{ t: 'x' }] }),
      failed('c3', 'no_speech'),
      failed('c4', 'erased', { words_erased_at: '2026-12-17T08:00:00Z' }),
      failed('c5', 'timeout', { account_id: 'other' }),
    ]);
    await expect(retryFailed(w.db, ACC)).resolves.toBe(2);
    expect(
      w.tables.call_trial_calls.map((r) => [r.call_id, r.status, r.attempts])
    ).toEqual([
      ['c1', 'queued', 0],
      ['c2', 'transcribed', 0],
      ['c3', 'failed', 3],
      ['c4', 'failed', 3],
      ['c5', 'failed', 3],
    ]);
  });
});

describe('saveVerdict', () => {
  it('keeps who said it, and takes it back', async () => {
    const w = world([
      trialRow('c1', { audio_seconds: 90 }),
      trialRow('c2'),
      trialRow('c3', { account_id: 'other', audio_seconds: 90 }),
    ]);
    await expect(saveVerdict(w.db, ACC, 'c1', 'me', 'partly')).resolves.toBe(
      true
    );
    expect(w.tables.call_trial_calls[0]).toMatchObject({
      verdict: 'partly',
      verdict_by: 'me',
    });
    await expect(saveVerdict(w.db, ACC, 'c1', 'me', null)).resolves.toBe(true);
    expect(w.tables.call_trial_calls[0]).toMatchObject({
      verdict: null,
      verdict_by: null,
      verdict_at: null,
    });
    // Nothing written down yet, or another workspace's.
    await expect(saveVerdict(w.db, ACC, 'c2', 'me', 'good')).resolves.toBe(
      false
    );
    await expect(saveVerdict(w.db, ACC, 'c3', 'me', 'good')).resolves.toBe(
      false
    );
  });
});

describe('migration 448', () => {
  const sql = readFileSync(
    join(__dirname, '../../../supabase/migrations/448_call_analysis_trial.sql'),
    'utf8'
  );
  const listed = (column: string) =>
    [
      ...sql
        .match(new RegExp(`\\b${column} IN \\(([^)]*)\\)`))![1]
        .matchAll(/'([a-z_]+)'/g),
    ].map((m) => m[1]);

  it('knows the same states and verdicts', () => {
    const states: Record<TrialStatus, true> = {
      queued: true,
      transcribing: true,
      transcribed: true,
      analysing: true,
      done: true,
      failed: true,
    };
    expect(listed('status').sort()).toEqual(Object.keys(states).sort());
    expect(listed('verdict').sort()).toEqual([...VERDICTS].sort());
  });

  it('names no reason the page has no words for', () => {
    const used = [
      ...sql.matchAll(/error = CASE .*?(?:THEN|ELSE) '([a-z_]+)' END/g),
    ].map((m) => m[1]);
    expect(used).toEqual(['erased', 'interrupted']);
    for (const e of used) expect(CALL_ERRORS).toContain(e);
  });
});
