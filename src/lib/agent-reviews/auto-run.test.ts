// The job behind automatic call reviews (413), against a small in-memory
// queue: what each outcome does to the call and to the run, and the two
// promises (no recording outside our network, only masked text to the AI).
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { AiError, type AiConfig } from '@/lib/ai/types';
import type { runAnalysisModel } from '@/lib/call-analysis/run-model';
import { TRANSCRIBE_MAX_BYTES } from '@/lib/pbx/transcribe';

import { runAutoReviews } from './auto-run';

const ACC = 'acc-1';
const START = Date.UTC(2026, 11, 10, 8, 0, 0);
const MIN = 60_000;
const ENV = { CALL_TRANSCRIBE_URL: 'http://127.0.0.1:8092' };
const AI = { provider: 'deepseek', model: 'deepseek-chat' } as AiConfig;
const TEXT = 'We talked about a business account and its monthly fee. '.repeat(
  5
);
const SENTIMENT = { overall: 'positive', summary: 'Friendly.' };
const report = (coaching: unknown = { score: 7 }) =>
  JSON.stringify({ sentiment: SENTIMENT, coaching });

interface Transcript {
  account_id: string;
  status: 'working' | 'done' | 'failed';
  body: string | null;
  attempts: number;
  updated_at: string;
}
interface Call {
  id: string;
  account?: string;
  attempts?: number;
  talk?: number;
  bytes?: number;
  score?: number;
  transcript?: Partial<Transcript>;
}
interface Queued extends Call {
  state: string;
  tries: number;
  dueAt: number;
  claim: string | null;
}
type Args = Record<string, unknown>;

/** The queue's functions and the tables the job touches. */
function world(opts: {
  calls?: Call[];
  /** The next longest: each takes a skipped call's place at a pick. */
  reserve?: Call[];
  accounts?: string[];
  settingsError?: { code: string };
  /** A function or table that does not answer. */
  broken?: string[];
  saveError?: string;
  noAudio?: boolean;
  /** The claim is another run's by the time it is settled. */
  lostClaim?: boolean;
  /** Why the run before this one stopped. */
  lastReason?: string;
}) {
  const clock = { now: START };
  const queue: Queued[] = [];
  const waiting = [...(opts.calls ?? [])];
  const reserve = [...(opts.reserve ?? [])];
  const transcripts = new Map<string, Transcript>();
  const finishes: Args[] = [];
  const notes: Array<[unknown, unknown]> = [];
  const claims: unknown[] = [];
  const analyses: Args[] = [];
  const orders: unknown[] = [];
  let picks = 0;
  const down = { code: '57014', message: 'secret database words' };

  const enqueue = (c: Call) => {
    queue.push({
      ...c,
      state: 'queued',
      tries: (c.attempts ?? 1) - 1,
      dueAt: 0,
      claim: null,
    });
    if (c.transcript)
      transcripts.set(c.id, {
        account_id: c.account ?? ACC,
        status: 'done',
        body:
          c.transcript.status && c.transcript.status !== 'done' ? null : TEXT,
        attempts: 1,
        updated_at: new Date(START).toISOString(),
        ...c.transcript,
      });
  };
  const functions: Record<string, (a: Args) => unknown> = {
    agent_call_reviews_pick: () => {
      picks += 1;
      const before = queue.length;
      waiting.splice(0).forEach(enqueue);
      const skipped = queue.filter((c) => c.state === 'skipped').length;
      const taken = (opts.reserve?.length ?? 0) - reserve.length;
      reserve.splice(0, skipped - taken).forEach(enqueue);
      return queue.length - before;
    },
    agent_call_reviews_claim: (a) => {
      const c = queue.find(
        (q) =>
          q.state === 'queued' &&
          q.dueAt <= clock.now &&
          (q.account ?? ACC) === a.p_account
      );
      if (!c) return null;
      claims.push(c.id);
      Object.assign(c, {
        state: 'working',
        tries: c.tries + 1,
        claim: a.p_claim,
      });
      const t = transcripts.get(c.id);
      return {
        call_id: c.id,
        attempts: c.tries,
        direction: 'outbound',
        started_at: '2026-12-09T21:00:00Z',
        talk_seconds: c.talk ?? 240,
        storage_path: `secret-path/${c.id}.mp3`,
        bytes: c.bytes ?? 1000,
        transcript_status: t?.status ?? null,
        transcript_attempts: t?.attempts ?? 0,
        transcript_updated_at: t?.updated_at ?? null,
        report_score: c.score ?? null,
      };
    },
    agent_call_reviews_finish: (a) => {
      const c = queue.find((q) => q.id === a.p_call && q.claim === a.p_claim);
      finishes.push(a);
      if (!c || opts.lostClaim) return null;
      if (a.p_refund) c.tries -= 1;
      c.state =
        a.p_outcome !== 'retry'
          ? String(a.p_outcome)
          : c.tries >= 3
            ? 'failed'
            : 'queued';
      c.claim = null;
      c.dueAt = clock.now + Number(a.p_retry_minutes) * MIN;
      return c.state;
    },
    agent_call_reviews_note_run: (a) => {
      notes.push([a.p_account, a.p_paused]);
      return null;
    },
  };

  const download = vi.fn(async () =>
    opts.noAudio
      ? { data: null, error: { message: 'missing' } }
      : { data: new Blob(['audio']), error: null }
  );
  const from = (table: string) => {
    const filters: Args = {};
    let patch: Args | null = null;
    const settle = () => {
      if (opts.broken?.includes(table)) return { data: null, error: down };
      if (table === 'agent_call_review_settings')
        return opts.settingsError
          ? { data: null, error: opts.settingsError }
          : {
              data: (opts.accounts ?? [ACC]).map((account_id) => ({
                account_id,
                paused_reason: notes.at(-1)?.[1] ?? opts.lastReason ?? null,
              })),
              error: null,
            };
      if (table === 'agent_call_reviews')
        return {
          count: queue.filter(
            (c) =>
              (c.account ?? ACC) === filters.account_id &&
              c.state === filters.state &&
              c.tries > Number(filters['attempts >'])
          ).length,
          error: null,
        };
      const t = transcripts.get(String(filters.call_id));
      const mine = t && t.account_id === filters.account_id ? t : null;
      if (patch && mine) Object.assign(mine, patch);
      return { data: mine, error: null };
    };
    const q = {
      select: () => q,
      eq: (k: string, v: unknown) => {
        filters[k] = v;
        return q;
      },
      gt: (k: string, v: unknown) => {
        filters[`${k} >`] = v;
        return q;
      },
      order: (...o: unknown[]) => {
        orders.push(o);
        return q;
      },
      maybeSingle: async () => settle(),
      single: async () =>
        opts.saveError
          ? { data: null, error: { code: opts.saveError } }
          : { data: {}, error: null },
      update: (row: Args) => {
        patch = row;
        return q;
      },
      upsert: (row: Args) => {
        if (table === 'call_analyses') {
          if (!opts.saveError) analyses.push(row);
          return q;
        }
        // The table's CHECK.
        if (Number(row.attempts) > 10)
          return Promise.resolve({ error: { code: '23514' } });
        transcripts.set(String(row.call_id), {
          ...(row as unknown as Transcript),
          updated_at: new Date(clock.now).toISOString(),
        });
        return Promise.resolve({ error: null });
      },
      then: (done: (v: unknown) => unknown) =>
        Promise.resolve(settle()).then(done),
    };
    return q;
  };
  const db = {
    from,
    storage: { from: () => ({ download }) },
    rpc: async (fn: string, a: Args) =>
      opts.broken?.includes(fn)
        ? { data: null, error: down }
        : { data: functions[fn](a), error: null },
  } as unknown as SupabaseClient;

  // The speech service: asked whether it is there, then for a recording.
  const health = vi.fn<typeof fetch>(async () => Response.json({ ok: true }));
  const fetcher = vi.fn<typeof fetch>(async () =>
    Response.json({ text: TEXT })
  );
  const runModel = vi.fn<typeof runAnalysisModel>(async () => report());
  const stop = new AbortController();
  const run = (env: Record<string, string> = ENV) =>
    runAutoReviews({
      db,
      now: () => clock.now,
      env,
      fetcher: (url, init) =>
        (String(url).endsWith('/healthz') ? health : fetcher)(url, init),
      loadConfig: async () => AI,
      runModel,
      locale: 'en',
      signal: stop.signal,
    });
  return {
    db,
    run,
    stop,
    clock,
    health,
    fetcher,
    runModel,
    download,
    transcripts,
    finishes,
    notes,
    claims,
    analyses,
    orders,
    picks: () => picks,
  };
}
type World = ReturnType<typeof world>;

const calls = (n: number, extra: Partial<Call> = {}): Call[] =>
  Array.from({ length: n }, (_, i) => ({ id: `call-${i + 1}`, ...extra }));
const WRITTEN = { transcript: {} };
const status = (code: number) => (w: World) =>
  w.fetcher.mockImplementation(
    async () => new Response('secret service words', { status: code })
  );
const speechThrows = (err: Error) => (w: World) =>
  w.fetcher.mockRejectedValue(err);
const broken = (code: string) =>
  new TypeError('fetch failed', {
    cause: Object.assign(new Error('secret'), { code }),
  });
const says = (text: string) => (w: World) =>
  w.fetcher.mockImplementation(async () => Response.json({ text }));
const aiThrows =
  (o: { code?: string; upstreamStatus?: number }) => (w: World) =>
    w.runModel.mockRejectedValue(new AiError('secret provider words', o));
const aiSays = (answer: string) => (w: World) =>
  w.runModel.mockResolvedValue(answer);

let logs: ReturnType<typeof vi.spyOn>[];
beforeEach(() => {
  logs = (['log', 'warn', 'error'] as const).map((m) =>
    vi.spyOn(console, m).mockImplementation(() => {})
  );
});
afterEach(() => {
  // Whatever happened: codes and counts only.
  expect(JSON.stringify(logs.map((l) => l.mock.calls))).not.toMatch(
    /secret|call-\d|business account/
  );
  vi.restoreAllMocks();
});

describe('a call that can be reviewed', () => {
  it('is written down, scored, saved for nobody and done', async () => {
    const w = world({ calls: calls(1) });
    expect(await w.run()).toEqual({
      done: 1,
      skipped: 0,
      retried: 0,
      failed: 0,
      paused: [],
    });
    expect(w.finishes).toMatchObject([
      { p_call: 'call-1', p_outcome: 'done', p_score: 7, p_reason: null },
    ]);
    expect(w.analyses).toMatchObject([
      {
        call_id: 'call-1',
        account_id: ACC,
        created_by: null,
        locale: 'en',
        agent_score: 7,
        model: 'deepseek-chat',
      },
    ]);
    expect(w.runModel.mock.calls[0].slice(3)).toEqual([
      ACC,
      { use: 'call_review', timeoutMs: 120_000 },
    ]);
    // 21:00 UTC is the next day in Dubai.
    expect(w.runModel.mock.calls[0][2][0].content).toContain('2026-12-10');
    expect(w.notes).toEqual([[ACC, null]]);
  });

  it('with a report already takes its score: no speech, no AI', async () => {
    const w = world({ calls: calls(1, { score: 9 }) });
    await w.run();
    expect(w.finishes).toMatchObject([{ p_outcome: 'done', p_score: 9 }]);
    expect(w.download).not.toHaveBeenCalled();
    expect(w.runModel).not.toHaveBeenCalled();
  });

  it('with a transcript already is not sent to speech', async () => {
    const w = world({ calls: calls(1, WRITTEN) });
    expect((await w.run()).done).toBe(1);
    expect(w.download).not.toHaveBeenCalled();
  });

  it('being written down by the phone system waits, its try given back', async () => {
    const at = (min: number) => new Date(START - min * MIN).toISOString();
    const w = world({
      calls: [
        { id: 'call-1', transcript: { status: 'working', updated_at: at(29) } },
        { id: 'call-2', transcript: { status: 'working', updated_at: at(31) } },
      ],
    });
    expect(await w.run()).toMatchObject({ retried: 1, done: 1, paused: [] });
    expect(w.finishes[0]).toMatchObject({
      p_outcome: 'retry',
      p_reason: 'speech_failed',
      p_retry_minutes: 30,
      p_refund: true,
    });
    expect(w.fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([
    [10, 3],
    [240, 8],
    [3600, 25],
  ])('of %i s gives speech %i minutes', async (talk, minutes) => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await world({ calls: calls(1, { talk }) }).run();
    expect(timeout).toHaveBeenCalledWith(minutes * MIN);
  });

  it('still saves after more tries than the transcript row can count', async () => {
    const w = world({
      calls: calls(1, { transcript: { status: 'failed', attempts: 10 } }),
    });
    expect((await w.run()).done).toBe(1);
    expect(w.transcripts.get('call-1')?.attempts).toBe(10);
  });
});

describe('the two promises', () => {
  it('never sends a recording outside our network', async () => {
    const w = world({ calls: calls(1) });
    const out = await w.run({ CALL_TRANSCRIBE_URL: 'https://stt.example.com' });
    expect(out.paused).toEqual(['speech_not_own']);
    expect(w.fetcher).not.toHaveBeenCalled();
    expect(w.download).not.toHaveBeenCalled();
    expect(w.claims).toEqual([]);
    expect(w.notes).toEqual([[ACC, 'speech_not_own']]);
  });

  it('gives the AI only masked text', async () => {
    const spoken = 'zero five zero one two three four five six seven';
    const w = world({ calls: calls(1) });
    says(`${TEXT} Call me on 0501234567, that is ${spoken}. ${TEXT}`)(w);
    expect((await w.run()).done).toBe(1);
    const sent = JSON.stringify(w.runModel.mock.calls);
    expect(sent).toContain('monthly fee');
    expect(sent).not.toContain('0501234567');
    expect(sent).not.toContain(spoken);
  });
});

describe('trouble that is not the call’s: the try is given back, the run stops', () => {
  it.each<[string, (w: World) => unknown, string, string]>([
    [
      'speech unreachable',
      speechThrows(broken('ECONNREFUSED')),
      'speech_failed',
      'speech_unreachable',
    ],
    // Its container is starting: Docker takes the connection and resets it.
    [
      'speech not answering yet',
      (w) => {
        w.health.mockRejectedValue(broken('ECONNRESET'));
        w.fetcher.mockRejectedValue(broken('ECONNRESET'));
      },
      'speech_failed',
      'speech_unreachable',
    ],
    [
      'speech unavailable (503)',
      status(503),
      'speech_failed',
      'speech_unreachable',
    ],
    ['speech refused (401)', status(401), 'speech_failed', 'speech_refused'],
    [
      'AI spend cap',
      aiThrows({ code: 'ai_spend_cap' }),
      'ai_failed',
      'ai_spend_cap',
    ],
    [
      'AI transfer rule',
      aiThrows({ code: 'transfer_basis_required' }),
      'ai_failed',
      'ai_transfer',
    ],
    [
      'AI balance (402)',
      aiThrows({ code: 'rate_limited', upstreamStatus: 402 }),
      'ai_failed',
      'ai_balance',
    ],
    [
      'AI invalid_key',
      aiThrows({ code: 'invalid_key' }),
      'ai_failed',
      'ai_key',
    ],
    [
      'AI key_decrypt_failed',
      aiThrows({ code: 'key_decrypt_failed' }),
      'ai_failed',
      'ai_key',
    ],
    ['AI 401', aiThrows({ upstreamStatus: 401 }), 'ai_failed', 'ai_key'],
    ['AI 403', aiThrows({ upstreamStatus: 403 }), 'ai_failed', 'ai_key'],
  ])('%s', async (_, arrange, reason, pause) => {
    // On its last try: without the refund it would be failed for good.
    const w = world({ calls: calls(2, { attempts: 3 }) });
    arrange(w);
    expect(await w.run()).toMatchObject({
      retried: 1,
      failed: 0,
      paused: [pause],
    });
    expect(w.finishes).toMatchObject([
      {
        p_outcome: 'retry',
        p_reason: reason,
        p_retry_minutes: 0,
        p_refund: true,
      },
    ]);
    expect(w.claims).toEqual(['call-1']);
    expect(w.notes).toEqual([[ACC, pause]]);
  });
});

describe('a call passed over: skipped, and the run goes on', () => {
  it.each<[string, (w: World) => unknown, string, Partial<Call>?]>([
    ['speech empty', says('  '), 'no_speech'],
    ['speech too_large (413)', status(413), 'too_large'],
    ['speech rejected for good (400)', status(400), 'unreadable'],
    ['under 200 characters', says(`  ${'a'.repeat(199)}  `), 'too_few_words'],
    ['coaching is null', aiSays(report(null)), 'no_conversation', WRITTEN],
    [
      'the text went while it was read',
      (w) =>
        w.fetcher.mockImplementation(async () => {
          w.transcripts.clear();
          return Response.json({ text: TEXT });
        }),
      'call_gone',
    ],
  ])('%s', async (_, arrange, reason, extra) => {
    const w = world({ calls: calls(4, extra) });
    arrange(w);
    expect(await w.run()).toMatchObject({ skipped: 4, done: 0, paused: [] });
    expect(w.finishes).toHaveLength(4);
    for (const f of w.finishes)
      expect(f).toMatchObject({
        p_outcome: 'skipped',
        p_reason: reason,
        p_score: null,
      });
    expect(w.analyses).toEqual([]);
    expect(w.notes).toEqual([[ACC, null]]);
  });

  it('a file over the limit is not even downloaded', async () => {
    const w = world({ calls: calls(1, { bytes: TRANSCRIBE_MAX_BYTES + 1 }) });
    await w.run();
    expect(w.finishes).toMatchObject([
      { p_outcome: 'skipped', p_reason: 'too_large' },
    ]);
    expect(w.download).not.toHaveBeenCalled();
  });

  it.each([
    ['speech gone (erased at the claim)', {}, 'call_transcripts'],
    ['save says no_transcript', WRITTEN, 'call_analyses'],
  ])('%s', async (_, extra, table) => {
    const w = world({ calls: calls(1, extra), saveError: '23503' });
    if (table === 'call_transcripts') {
      const from = w.db.from.bind(w.db);
      w.db.from = ((t: string) =>
        Object.assign(
          from(t),
          t === table && { upsert: async () => ({ error: { code: '23503' } }) }
        )) as typeof w.db.from;
    }
    expect(await w.run()).toMatchObject({ skipped: 1, paused: [] });
    expect(w.finishes).toMatchObject([
      { p_outcome: 'skipped', p_reason: 'call_gone' },
    ]);
  });

  it('is replaced by the next longest in the same run', async () => {
    const w = world({ calls: calls(2, WRITTEN), reserve: [{ id: 'call-9' }] });
    w.runModel.mockResolvedValueOnce(report(null));
    expect(await w.run()).toMatchObject({ skipped: 1, done: 2 });
    expect(w.claims).toEqual(['call-1', 'call-2', 'call-9']);
    expect(w.picks()).toBe(2);
  });

  it('nothing skipped: no second pick', async () => {
    const w = world({ calls: calls(2, WRITTEN) });
    await w.run();
    expect(w.picks()).toBe(1);
  });
});

describe('trouble that may be the call’s: tried later, a stop at the third in a row', () => {
  const timedOut = Object.assign(new Error('slow'), { name: 'TimeoutError' });
  const none = () => {};
  type Opts = Parameters<typeof world>[0];
  it.each<[string, (w: World) => unknown, string, string, Opts?]>([
    [
      'speech no_audio (our storage)',
      none,
      'internal',
      'internal',
      { noAudio: true },
    ],
    [
      'speech timeout',
      speechThrows(timedOut),
      'speech_failed',
      'speech_failing',
    ],
    ['speech 500', status(500), 'speech_failed', 'speech_failing'],
    [
      'speech breaking off',
      speechThrows(broken('ECONNRESET')),
      'speech_failed',
      'speech_failing',
    ],
    [
      'any other AiError',
      aiThrows({ code: 'timeout' }),
      'ai_failed',
      'ai_failing',
    ],
    [
      'an answer that does not parse',
      aiSays('Sorry, no.'),
      'bad_answer',
      'ai_failing',
    ],
    ['save says failed', none, 'internal', 'internal', { saveError: '57014' }],
    [
      'an unexpected throw',
      (w) => w.runModel.mockRejectedValue(new TypeError('secret')),
      'internal',
      'internal',
    ],
    [
      'the transcript table not answering',
      none,
      'internal',
      'internal',
      { broken: ['call_transcripts'], calls: calls(5, WRITTEN) },
    ],
  ])('%s', async (_, arrange, reason, pause, opts) => {
    const w = world({ calls: calls(5), ...opts });
    arrange(w);
    expect(await w.run()).toMatchObject({
      retried: 3,
      done: 0,
      skipped: 0,
      paused: [pause],
    });
    expect(w.finishes).toHaveLength(3);
    for (const f of w.finishes)
      expect(f).toMatchObject({
        p_outcome: 'retry',
        p_reason: reason,
        p_retry_minutes: 30,
        p_refund: false,
      });
  });

  it('a recording the service breaks down over does not hold up the rest', async () => {
    const w = world({ calls: calls(3) });
    const up = async () => Response.json({ ok: true });
    // Down from the first recording until the next run.
    w.health.mockImplementationOnce(up).mockRejectedValueOnce(broken('x'));
    w.fetcher.mockRejectedValueOnce(broken('UND_ERR_SOCKET'));
    expect(await w.run()).toMatchObject({
      retried: 2,
      paused: ['speech_unreachable'],
    });
    expect(w.finishes.map((f) => f.p_refund)).toEqual([false, true]);
    expect(await w.run()).toMatchObject({ done: 2, paused: [] });
    expect(w.claims).toEqual(['call-1', 'call-2', 'call-2', 'call-3']);
  });

  it('a claim the database refuses is not taken for an erased call', async () => {
    const w = world({ calls: calls(1) });
    const from = w.db.from.bind(w.db);
    w.db.from = ((t: string) =>
      Object.assign(
        from(t),
        t === 'call_transcripts' && {
          upsert: async () => ({ error: { code: '57014' } }),
        }
      )) as typeof w.db.from;
    expect(await w.run()).toMatchObject({ retried: 1, skipped: 0 });
    expect(w.finishes[0]).toMatchObject({ p_reason: 'internal' });
  });

  it('a bad answer counts with a failed call; a good one starts over', async () => {
    const w = world({ calls: calls(6, WRITTEN) });
    const fails = () => Promise.reject(new AiError('x', { code: 'timeout' }));
    w.runModel
      .mockImplementationOnce(fails)
      .mockResolvedValueOnce('no')
      .mockResolvedValueOnce(report())
      .mockResolvedValueOnce('no')
      .mockImplementationOnce(fails)
      .mockResolvedValueOnce('no');
    expect(await w.run()).toMatchObject({
      done: 1,
      retried: 5,
      paused: ['ai_failing'],
    });
  });

  it('waits longer each time, and the third try fails it', async () => {
    const w = world({
      calls: [
        { id: 'call-1', attempts: 2 },
        { id: 'call-2', attempts: 3 },
      ],
    });
    status(500)(w);
    expect(await w.run()).toMatchObject({ retried: 1, failed: 1, paused: [] });
    expect(w.finishes.map((f) => f.p_retry_minutes)).toEqual([60, 90]);
  });
});

describe('the app is told to stop', () => {
  /** A request that ends only when its signal says so, like fetch's. */
  const waits = (started: () => void) =>
    vi.fn<typeof fetch>(
      (_, init) =>
        new Promise((_, reject) => {
          const signal = init!.signal!;
          const end = () => reject(signal.reason);
          if (signal.aborted) return end();
          signal.addEventListener('abort', end);
          started();
        })
    );
  const given = {
    p_call: 'call-1',
    p_outcome: 'retry',
    p_retry_minutes: 0,
    p_refund: true,
  };

  it.each<[string, (w: World, stop: () => void) => unknown]>([
    [
      'while the speech service is asked whether it is there',
      (w, stop) => w.health.mockImplementation(waits(stop)),
    ],
    [
      'while the recording is fetched',
      (w, stop) =>
        w.download.mockImplementation(async () => {
          stop();
          return { data: null, error: { message: 'aborted' } };
        }),
    ],
    [
      'while a recording is written down',
      (w, stop) => w.fetcher.mockImplementation(waits(stop)),
    ],
    [
      'while the AI reads',
      (w, stop) =>
        w.runModel.mockImplementation(() => {
          queueMicrotask(stop);
          return new Promise(() => {});
        }),
    ],
    [
      'just before the AI is asked',
      (w, stop) =>
        w.fetcher.mockImplementation(async () => {
          stop();
          return Response.json({ text: TEXT });
        }),
    ],
  ])(
    '%s: the call goes back as it was and the run ends',
    async (_, arrange) => {
      // On its last try: without the refund it would be failed for good.
      const w = world({ calls: calls(2, { attempts: 3 }) });
      arrange(w, () => w.stop.abort());
      expect(await w.run()).toEqual({
        done: 0,
        skipped: 0,
        retried: 1,
        failed: 0,
        paused: [],
      });
      expect(w.finishes).toMatchObject([given]);
      // So an earlier run's reason stays, as it may still hold.
      expect(w.notes).toEqual([]);
      expect(w.analyses).toEqual([]);
    }
  );

  it('after a call got through: the earlier reason is gone', async () => {
    const w = world({
      calls: [...calls(1, WRITTEN), ...calls(2).slice(1)],
      lastReason: 'speech_unreachable',
    });
    w.fetcher.mockImplementation(waits(() => w.stop.abort()));
    expect(await w.run()).toMatchObject({ done: 1, retried: 1, paused: [] });
    expect(w.notes).toEqual([[ACC, null]]);
  });

  it('the AI is not asked about a call once stopped', async () => {
    const w = world({ calls: calls(1) });
    w.fetcher.mockImplementation(async () => {
      w.stop.abort();
      return Response.json({ text: TEXT });
    });
    await w.run();
    expect(w.runModel).not.toHaveBeenCalled();
    expect(w.transcripts.get('call-1')).toMatchObject({ status: 'done' });
  });

  it('before the run: no workspace is looked at', async () => {
    const w = world({ calls: calls(1) });
    w.stop.abort();
    expect(await w.run()).toMatchObject({ retried: 0, paused: [] });
    expect(w.picks()).toBe(0);
    expect(w.notes).toEqual([]);
  });

  it('a late failure of the AI call given up on goes unnoticed', async () => {
    const w = world({ calls: calls(1, WRITTEN) });
    let fail: (err: Error) => void = () => {};
    w.runModel.mockImplementation(() => {
      queueMicrotask(() => w.stop.abort());
      return new Promise((_, reject) => (fail = reject));
    });
    await w.run();
    const unhandled = vi.fn();
    process.once('unhandledRejection', unhandled);
    fail(new AiError('secret', { code: 'timeout' }));
    await new Promise((r) => setTimeout(r, 5));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
});

describe('a reason three failures in a row left', () => {
  const failing = (w: World) =>
    w.runModel.mockRejectedValue(new AiError('x', { code: 'timeout' }));
  const working = (w: World) => w.runModel.mockResolvedValue(report());
  const later = (w: World, minutes: number) => {
    w.clock.now += minutes * MIN;
    return w.run();
  };

  it('holds while the calls wait for their next try, and until one gets through', async () => {
    const w = world({ calls: calls(3, WRITTEN) });
    w.runModel.mockImplementation(async () => {
      // So that they come due one by one.
      w.clock.now += 2 * MIN;
      throw new AiError('x', { code: 'timeout' });
    });
    expect((await w.run()).paused).toEqual(['ai_failing']);
    // Nothing is due yet.
    expect(await later(w, 5)).toMatchObject({
      retried: 0,
      paused: ['ai_failing'],
    });
    // One is, and fails again.
    failing(w);
    expect(await later(w, 21)).toMatchObject({
      retried: 1,
      paused: ['ai_failing'],
    });
    working(w);
    expect(await later(w, 3)).toMatchObject({ done: 1, paused: [] });
    expect(w.notes.map(([, reason]) => reason)).toEqual([
      'ai_failing',
      'ai_failing',
      'ai_failing',
      null,
    ]);
  });

  it('goes once no call is left to try again', async () => {
    const w = world({ calls: calls(3, { ...WRITTEN, attempts: 3 }) });
    failing(w);
    expect(await w.run()).toMatchObject({ failed: 3, paused: ['ai_failing'] });
    expect((await later(w, 5)).paused).toEqual([]);
  });

  it('is the only kind kept: the rest is checked again every run', async () => {
    const w = world({
      calls: calls(1, { transcript: { status: 'working' }, attempts: 2 }),
      lastReason: 'ai_off',
    });
    expect(await w.run()).toMatchObject({ retried: 1, paused: [] });
  });
});

describe('the run', () => {
  it.each(['pick', 'claim', 'finish'])(
    'stops the workspace when %s itself fails, and goes on to the next',
    async (fn) => {
      const w = world({
        accounts: [ACC, 'acc-2'],
        calls: calls(2, WRITTEN),
        broken: [`agent_call_reviews_${fn}`],
      });
      expect(await w.run()).toEqual({
        done: 0,
        skipped: 0,
        retried: 0,
        failed: 0,
        paused: fn === 'finish' ? ['internal'] : ['internal', 'internal'],
      });
      expect(w.claims).toHaveLength(fn === 'finish' ? 1 : 0);
      expect(w.notes.map(([a]) => a)).toEqual([ACC, 'acc-2']);
    }
  );

  it('counts nothing for a claim that is no longer ours', async () => {
    const w = world({ calls: calls(1, WRITTEN), lostClaim: true });
    expect(await w.run()).toEqual({
      done: 0,
      skipped: 0,
      retried: 0,
      failed: 0,
      paused: [],
    });
  });

  it('only logs a note_run that fails', async () => {
    const w = world({
      calls: calls(1, WRITTEN),
      broken: ['agent_call_reviews_note_run'],
    });
    expect(await w.run()).toMatchObject({ done: 1, paused: [] });
    expect(console.error).toHaveBeenCalledWith(
      '[auto-reviews] note_run failed:',
      '57014'
    );
  });

  it('claims nothing once ten minutes old; a workspace not reached stays first in line', async () => {
    const w = world({
      accounts: [ACC, 'acc-2'],
      calls: [
        ...calls(3, WRITTEN),
        { id: 'call-8', account: 'acc-2', transcript: {} },
      ],
    });
    w.runModel.mockImplementation(async () => {
      w.clock.now += 5 * MIN;
      return report();
    });
    expect((await w.run()).done).toBe(2);
    expect(w.claims).toEqual(['call-1', 'call-2']);
    expect(w.notes).toEqual([[ACC, null]]);
    expect(w.orders).toEqual([
      ['last_run_at', { ascending: true, nullsFirst: true }],
    ]);
  });

  it.each(['PGRST205', '42P01'])(
    'does nothing before 413 (%s)',
    async (code) => {
      const w = world({ settingsError: { code } });
      expect((await w.run()).paused).toEqual([]);
      expect(w.notes).toEqual([]);
    }
  );

  it('throws when the switches cannot be read', async () => {
    await expect(
      world({ settingsError: { code: '57014' } }).run()
    ).rejects.toMatchObject({ name: 'DbError', code: '57014' });
  });
});
