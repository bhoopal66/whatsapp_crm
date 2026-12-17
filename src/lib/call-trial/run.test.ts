// One step of the trial against an in-memory queue: what each outcome does
// to the call and its cost, and what may leave for Together, when.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createFakeDb, type Row } from '@/lib/pbx/__tests__/fake-db';
import type { TransferInput } from '@/lib/privacy/ai-transfer';
import { encrypt } from '@/lib/whatsapp/encryption';

import { runTrialStep } from './run';

const ACC = 'acc-1';
const CALL = 'call-1';
const KEY = 'tgp_v1_not_a_real_key_0000';
const NOW = Date.UTC(2026, 11, 17, 9, 0, 0);
const PATH = 'account-acc-1/2026/secret-path.wav';

const LINES = [
  { s: 1, a: 0, b: 2, t: 'Good morning, do you need a business account?' },
  { s: 2, a: 2, b: 4, t: 'Yes, call me on 0501234567 tomorrow.' },
];
const SPEECH = {
  text: 'all',
  language: 'english',
  duration: 120,
  speaker_segments: [
    { speaker_id: 'A', start: 0, end: 2, text: LINES[0].t },
    { speaker_id: 'B', start: 2, end: 4, text: LINES[1].t },
  ],
};
const ANALYSIS = {
  sentiment: { overall: 'positive', summary: 'Friendly.' },
  keyPhrases: ['business account'],
  coaching: { score: 8, strengths: ['Asked first.'], improvements: [] },
  teamSpeaker: 1,
};
const chat = (content: unknown, tokens = [1000, 500]) =>
  Response.json({
    choices: [
      {
        message: {
          content:
            typeof content === 'string' ? content : JSON.stringify(content),
        },
      },
    ],
    usage: { prompt_tokens: tokens[0], completion_tokens: tokens[1] },
  });

const CLAIM: Record<string, [string, string]> = {
  queued: ['transcribing', 'speech'],
  transcribed: ['analysing', 'analysis'],
};

function world(
  over: {
    call?: Row;
    key?: string | null;
    playable?: boolean;
    recording?: Row | null;
    audio?: 'ok' | 'missing' | 'throws';
    allowed?: boolean;
    answers?: (Response | Error)[];
    /** Runs while Together is at work. */
    meanwhile?: (row: Row) => void;
    /** This save of the call fails, counted from 1. */
    failSave?: number;
  } = {}
) {
  const row: Row = {
    call_id: CALL,
    account_id: ACC,
    user_id: 'u1',
    status: 'queued',
    attempts: 0,
    error: null,
    lines: null,
    audio_seconds: null,
    speech_ms: null,
    speech_cost_usd: 0,
    analysis_ms: null,
    prompt_tokens: 0,
    completion_tokens: 0,
    analysis_cost_usd: 0,
    agent_score: null,
    agent_speaker: null,
    words_erased_at: null,
    verdict: null,
    call: {
      direction: 'outbound',
      started_at: '2026-12-16T21:00:00Z',
      talk_seconds: 118,
      contact: { name: 'Test Customer' },
    },
    ...over.call,
  };
  const order: string[] = [];
  const fake = createFakeDb(
    {
      call_trial_settings:
        over.key === null
          ? []
          : [
              {
                account_id: ACC,
                api_key_encrypted: encrypt(over.key ?? KEY),
                key_saved_at: '2026-12-17T08:00:00Z',
              },
            ],
      call_trial_calls: [row],
      call_recordings:
        over.recording === null
          ? []
          : [
              {
                call_id: CALL,
                account_id: ACC,
                storage_path: PATH,
                bytes: 2_000_000,
                erased_at: null,
                ...over.recording,
              },
            ],
    },
    {
      call_trial_claim: (a) => {
        order.push('claim');
        const next = CLAIM[String(row.status)];
        if (!next || a.p_account !== ACC) return { data: [], error: null };
        row.status = next[0];
        row.attempts = Number(row.attempts) + 1;
        return {
          data: [{ call_id: CALL, stage: next[1], attempts: row.attempts }],
          error: null,
        };
      },
      pbx_recording_playable: () => ({
        data: over.playable !== false,
        error: null,
      }),
    }
  );
  let saves = 0;
  const from = fake.db.from.bind(fake.db);
  Object.assign(fake.db, {
    from: (table: string) => {
      const query = from(table);
      const update = query.update.bind(query);
      query.update = ((patch: never) => {
        if (table === 'call_trial_calls' && ++saves === over.failSave)
          fake.fail(table, 'update', { code: '57014', message: 'x' });
        return update(patch);
      }) as typeof query.update;
      return query;
    },
    storage: {
      from: (bucket: string) => ({
        download: async (path: string) => {
          order.push(`download ${bucket}/${path}`);
          if (over.audio === 'throws') throw new TypeError('terminated');
          return over.audio === 'missing'
            ? { data: null, error: { message: 'x' } }
            : { data: new Blob([new Uint8Array(64)]), error: null };
        },
      }),
    },
  });
  const checks: TransferInput[] = [];
  const sent: { url: string; body: unknown }[] = [];
  const answers = over.answers ?? [Response.json(SPEECH)];
  let clock = NOW;
  return {
    row,
    order,
    checks,
    sent,
    step: () =>
      runTrialStep({
        db: fake.db,
        accountId: ACC,
        locale: 'en',
        now: () => clock,
        transferCheck: async (input) => {
          order.push('transfer');
          checks.push(input);
          return over.allowed !== false;
        },
        fetcher: (async (url: unknown, init?: RequestInit) => {
          order.push('send');
          sent.push({ url: String(url), body: init?.body });
          clock += 5_000;
          over.meanwhile?.(row);
          const a = answers[Math.min(sent.length, answers.length) - 1];
          if (a instanceof Error) throw a;
          return a;
        }) as typeof fetch,
      }),
  };
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => vi.restoreAllMocks());

describe('before anything is sent', () => {
  it('stops without a key and takes no call', async () => {
    const w = world({ key: null });
    await expect(w.step()).resolves.toEqual({
      did: 'stopped',
      reason: 'no_key',
    });
    expect(w.order).toEqual([]);
  });

  it('says how many calls are still at work when there is none to take', async () => {
    await expect(
      world({ call: { status: 'analysing' } }).step()
    ).resolves.toEqual({ did: 'nothing', left: 1 });
    await expect(world({ call: { status: 'done' } }).step()).resolves.toEqual({
      did: 'nothing',
      left: 0,
    });
  });

  it('asks the transfer rule before the recording is opened or sent', async () => {
    const w = world();
    await w.step();
    expect(w.order).toEqual([
      'claim',
      'transfer',
      `download call-recordings/${PATH}`,
      'send',
    ]);
    expect(w.checks).toEqual([
      {
        accountId: ACC,
        destination: 'together',
        purpose: 'call_trial_speech',
        model: 'openai/whisper-large-v3',
        bytes: 2_000_000,
      },
    ]);
  });

  it.each(['queued', 'transcribed'])(
    'sends nothing the rule refuses, and gives a %s call back as it was',
    async (status) => {
      const w = world({
        allowed: false,
        call: { status, attempts: 1, lines: LINES },
      });
      await expect(w.step()).resolves.toEqual({
        did: 'stopped',
        reason: 'transfer_refused',
      });
      expect(w.sent).toEqual([]);
      expect(w.row).toMatchObject({ status, attempts: 1, claimed_at: null });
    }
  );

  it('leaves a recording alone that may not be played', async () => {
    for (const w of [
      world({ playable: false }),
      world({ recording: null }),
      world({ recording: { erased_at: '2026-12-17T08:59:00Z' } }),
    ]) {
      await w.step();
      expect(w.order).toEqual(['claim']);
      expect(w.row).toMatchObject({ status: 'failed', error: 'unplayable' });
    }
  });
});

describe('writing a recording down', () => {
  it('keeps the text, what it took and what it cost', async () => {
    const w = world();
    await expect(w.step()).resolves.toMatchObject({
      did: 'speech',
      row: {
        callId: CALL,
        status: 'transcribed',
        customer: 'Test Customer',
        audioSeconds: 120,
        speechUsd: 0.003,
        language: 'en',
        speakers: 2,
      },
    });
    expect(w.row).toMatchObject({
      status: 'transcribed',
      attempts: 0,
      claimed_at: null,
      lines: LINES,
      speech_model: 'openai/whisper-large-v3',
      speech_ms: 5000,
      speech_cost_usd: 0.003,
    });
    expect(w.sent[0].url).toBe(
      'https://api.together.ai/v1/audio/transcriptions'
    );
  });

  it('answers the page no words', async () => {
    const got = JSON.stringify(await world().step());
    expect(got).not.toContain('business account');
    expect(got).not.toContain(PATH);
  });

  it('counts the cost of a call nobody spoke in', async () => {
    const w = world({ answers: [Response.json({ text: '', duration: 60 })] });
    await w.step();
    expect(w.row).toMatchObject({
      status: 'failed',
      error: 'no_speech',
      audio_seconds: 60,
      speech_cost_usd: 0.0015,
    });
  });

  it.each(['missing', 'throws'] as const)(
    'tries again when the file is %s, three times in all',
    async (audio) => {
      const w = world({ audio });
      await w.step();
      expect(w.row).toMatchObject({
        status: 'queued',
        attempts: 1,
        error: 'no_audio',
        next_try_at: new Date(NOW + 20_000).toISOString(),
      });
      await w.step();
      expect(w.row).toMatchObject({
        status: 'queued',
        next_try_at: new Date(NOW + 40_000).toISOString(),
      });
      await w.step();
      expect(w.row).toMatchObject({ status: 'failed', error: 'no_audio' });
      expect(w.sent).toEqual([]);
    }
  );

  it.each([
    [401, 'key_refused'],
    [402, 'no_credit'],
    [403, 'not_allowed'],
    [404, 'model_missing'],
  ])('stops the run on %i and gives the call back', async (status, reason) => {
    const w = world({ answers: [Response.json({}, { status })] });
    await expect(w.step()).resolves.toEqual({ did: 'stopped', reason });
    expect(w.row).toMatchObject({
      status: 'queued',
      attempts: 0,
      claimed_at: null,
      error: null,
    });
  });

  it.each([
    [429, 'rate_limited', 'queued'],
    [503, 'unavailable', 'queued'],
    [400, 'rejected', 'failed'],
    [413, 'too_large', 'failed'],
  ])('after %i the call is %s and %s', async (status, error, next) => {
    const w = world({ answers: [Response.json({}, { status })] });
    await expect(w.step()).resolves.toMatchObject({ did: 'speech' });
    expect(w.row).toMatchObject({ status: next, error });
  });

  it('saves no words of a recording erased meanwhile', async () => {
    const w = world({
      // What the trigger of migration 448 does.
      meanwhile: (row) =>
        Object.assign(row, {
          status: 'failed',
          error: 'erased',
          words_erased_at: '2026-12-17T09:00:01Z',
        }),
    });
    await expect(w.step()).resolves.toMatchObject({
      did: 'speech',
      row: { status: 'failed', error: 'erased', wordsErased: true },
    });
    // What Together is paid for stays in the total.
    expect(w.row).toMatchObject({
      status: 'failed',
      error: 'erased',
      lines: null,
      audio_seconds: 120,
      speech_cost_usd: 0.003,
    });
  });

  it('keeps the cost, not the words, of an analysis whose recording went', async () => {
    const w = world({
      call: { status: 'transcribed', lines: LINES, audio_seconds: 120 },
      answers: [chat(ANALYSIS)],
      meanwhile: (row) =>
        Object.assign(row, {
          status: 'failed',
          error: 'erased',
          lines: null,
          words_erased_at: '2026-12-17T09:00:01Z',
        }),
    });
    await w.step();
    expect(w.row).toMatchObject({ status: 'failed', prompt_tokens: 1000 });
    expect(Number(w.row.analysis_cost_usd)).toBeGreaterThan(0);
    expect(w.row.insights ?? null).toBeNull();
    expect(w.row.coaching ?? null).toBeNull();
    expect(w.row.agent_score).toBeNull();
  });

  it('saves a billed answer at the second go', async () => {
    const w = world({ failSave: 1 });
    await expect(w.step()).resolves.toMatchObject({
      did: 'speech',
      row: { status: 'transcribed', speechUsd: 0.003 },
    });
    expect(w.row).toMatchObject({ status: 'transcribed', lines: LINES });
  });

  it('keeps the cost of an erased recording at the second go too', async () => {
    const w = world({
      // The first save matches nothing, the one of the figures fails.
      failSave: 2,
      meanwhile: (row) =>
        Object.assign(row, {
          status: 'failed',
          error: 'erased',
          words_erased_at: '2026-12-17T09:00:01Z',
        }),
    });
    await w.step();
    expect(w.row).toMatchObject({
      status: 'failed',
      lines: null,
      speech_cost_usd: 0.003,
    });
  });

  it('saves nothing over a later claim of the same call', async () => {
    const w = world({
      meanwhile: (row) => Object.assign(row, { attempts: 2 }),
    });
    await expect(w.step()).resolves.toEqual({ did: 'speech', row: null });
    expect(w.row).toMatchObject({ status: 'transcribing', lines: null });
  });
});

describe('reading a text', () => {
  const written = { status: 'transcribed', lines: LINES };

  it('keeps the analysis, the score and who our team member is', async () => {
    const w = world({ call: written, answers: [chat(ANALYSIS)] });
    await expect(w.step()).resolves.toMatchObject({
      did: 'analysis',
      row: { status: 'done', score: 8, analysisUsd: 0.0009 },
    });
    expect(w.row).toMatchObject({
      status: 'done',
      agent_score: 8,
      agent_speaker: 1,
      analysis_model: 'deepseek-ai/DeepSeek-V4.1-Flash',
      analysis_ms: 5000,
      prompt_tokens: 1000,
      completion_tokens: 500,
      analysis_cost_usd: 0.0009,
      finished_at: new Date(NOW + 5000).toISOString(),
    });
    expect(w.row.insights).toMatchObject({
      sentiment: { overall: 'positive' },
    });
    expect(w.checks[0]).toMatchObject({
      destination: 'together',
      purpose: 'call_trial_analysis',
    });
  });

  it('sends the text masked, with the speakers and no name or id', async () => {
    const w = world({ call: written, answers: [chat(ANALYSIS)] });
    await w.step();
    const body = String(w.sent[0].body);
    expect(body).toContain('Speaker 1: Good morning');
    expect(body).toContain('teamSpeaker');
    // The call's day in the UAE, not in UTC.
    expect(body).toContain('Day: 2026-12-17');
    for (const secret of ['0501234567', 'Test Customer', CALL, 'u1', PATH])
      expect(body).not.toContain(secret);
  });

  it('adds up the cost of answers that could not be read', async () => {
    const w = world({
      call: written,
      answers: [chat('no json'), chat(''), chat(ANALYSIS, [1000, 700])],
    });
    await w.step();
    expect(w.row).toMatchObject({
      status: 'transcribed',
      error: 'bad_answer',
      prompt_tokens: 1000,
      analysis_cost_usd: 0.0009,
    });
    await w.step();
    await w.step();
    expect(w.row).toMatchObject({
      status: 'done',
      prompt_tokens: 3000,
      completion_tokens: 1700,
      analysis_cost_usd: 0.00294,
    });
  });

  it('gives up after three, with what they cost', async () => {
    const w = world({
      call: written,
      answers: [chat('no json'), chat('no json'), chat('no json')],
    });
    await w.step();
    await w.step();
    await w.step();
    expect(w.row).toMatchObject({
      status: 'failed',
      error: 'bad_answer',
      analysis_cost_usd: 0.0027,
    });
  });

  it('sends nothing when the text is gone', async () => {
    const w = world({ call: { status: 'transcribed', lines: null } });
    await w.step();
    expect(w.sent).toEqual([]);
    expect(w.row).toMatchObject({ status: 'failed', error: 'erased' });
  });

  it('keeps a call nobody can be scored in', async () => {
    const w = world({
      call: written,
      answers: [chat({ ...ANALYSIS, coaching: null, teamSpeaker: 7 })],
    });
    await w.step();
    expect(w.row).toMatchObject({
      status: 'done',
      agent_score: null,
      agent_speaker: null,
      coaching: null,
    });
  });
});
