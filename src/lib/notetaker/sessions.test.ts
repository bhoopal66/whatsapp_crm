import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import { encrypt } from '@/lib/whatsapp/encryption';
import type { AiConfig } from '@/lib/ai/types';

import {
  NotetakerError,
  refreshLiveSessions,
  refreshSession,
  startSession,
  stopSession,
  writeNotesFor,
  type SessionRow,
} from './sessions';

type Row = Record<string, unknown>;
const LIVE = [
  'requested',
  'joining',
  'awaiting_admission',
  'needs_help',
  'active',
  'stopping',
];

/** An in-memory stand-in for the service-role client, enough for sessions.ts. */
function fakeDb() {
  const tables: Record<string, Row[]> = {
    notetaker_settings: [],
    notetaker_sessions: [],
    ai_usage_log: [],
  };
  let seq = 0;
  function query(table: string) {
    const rows = () => tables[table];
    const filters: ((r: Row) => boolean)[] = [];
    let patch: Row | null = null;
    let insert: Row | null = null;
    let limitN = Infinity;
    let wantRows = false;
    const matching = () => rows().filter((r) => filters.every((f) => f(r)));
    const run = (): { data: unknown; error: unknown } => {
      if (insert) {
        const r = { ...insert };
        if (
          table === 'notetaker_sessions' &&
          tables.notetaker_sessions.some(
            (x) =>
              x.account_id === r.account_id &&
              x.native_meeting_id === r.native_meeting_id &&
              LIVE.includes(String(x.status))
          )
        )
          return { data: null, error: { code: '23505' } };
        if (table === 'notetaker_sessions') {
          Object.assign(r, {
            id: `s${++seq}`,
            status: 'requested',
            status_detail: null,
            vexa_meeting_id: null,
            transcript: null,
            notes: null,
            notes_status: 'none',
            notes_error: null,
            platform: 'google_meet',
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            ended_at: null,
          });
          // As in Postgres, a value given wins over the column default.
          Object.assign(r, insert);
        }
        tables[table].push(r);
        return { data: r, error: null };
      }
      if (patch) {
        const hit = matching();
        for (const r of hit) Object.assign(r, patch);
        return {
          data: wantRows ? hit.map((r) => ({ id: r.id })) : null,
          error: null,
        };
      }
      return { data: matching().slice(0, limitN), error: null };
    };
    const q: Record<string, unknown> = {
      select: () => ((wantRows = true), q),
      eq: (c: string, v: unknown) => (filters.push((r) => r[c] === v), q),
      neq: (c: string, v: unknown) => (filters.push((r) => r[c] !== v), q),
      gte: (c: string, v: string) => (
        filters.push((r) => String(r[c]) >= v),
        q
      ),
      lt: (c: string, v: string) => (filters.push((r) => String(r[c]) < v), q),
      in: (c: string, vs: unknown[]) => (
        filters.push((r) => vs.includes(r[c])),
        q
      ),
      or: (expr: string) => {
        const cutoff = /updated_at\.lt\.([^)]+)\)/.exec(expr)?.[1] ?? '';
        filters.push(
          (r) =>
            LIVE.includes(String(r.status)) ||
            (r.notes_status === 'pending' && String(r.updated_at) < cutoff)
        );
        return q;
      },
      order: () => q,
      limit: (n: number) => ((limitN = n), q),
      update: (p: Row) => ((patch = p), (wantRows = false), q),
      insert: (r: Row) => ((insert = r), q),
      upsert: (r: Row) => {
        const i = tables[table].findIndex((x) => x.account_id === r.account_id);
        if (i >= 0) Object.assign(tables[table][i], r);
        else tables[table].push({ ...r });
        return Promise.resolve({ data: null, error: null });
      },
      single: async () => run(),
      maybeSingle: async () => {
        const out = run();
        return { data: (out.data as Row[])[0] ?? null, error: null };
      },
      then: (ok: (v: unknown) => unknown) => ok(run()),
    };
    return q;
  }
  const db = { from: query } as unknown as SupabaseClient;
  return { db, tables };
}

const ACCT = 'acct-1';
const AI = {
  provider: 'openai',
  model: 'gpt-x',
  apiKey: 'k',
  accountId: ACCT,
} as AiConfig;

function setup(opts: { ready?: boolean } = {}) {
  const { db, tables } = fakeDb();
  if (opts.ready !== false) {
    tables.notetaker_settings.push({
      account_id: ACCT,
      enabled: true,
      vexa_url: 'https://vexa.example.com',
      api_key_encrypted: encrypt('vexa-key-123'),
      bot_name: 'Taamul notes',
    });
  }
  const vexa = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>(
    async () =>
      new Response(JSON.stringify({ id: 42, status: 'requested' }), {
        status: 201,
      })
  );
  const writeNotes = vi.fn(async () => ({
    notes: {
      summary: 'Done.',
      keyPoints: ['A'],
      decisions: [],
      actionItems: [],
    },
    model: 'gpt-x',
    usage: { promptTokens: 10, completionTokens: 5, totalTokens: 15 },
  }));
  const deps = {
    admin: db,
    fetchImpl: vexa as unknown as typeof fetch,
    aiConfig: async () => AI,
    writeNotes: writeNotes as never,
  };
  return { deps, tables, vexa, writeNotes };
}

const start = (deps: Parameters<typeof startSession>[0]) =>
  startSession(deps, {
    accountId: ACCT,
    userId: 'u1',
    code: 'abc-defg-hij',
    title: 'Sales',
    contactId: null,
  });

describe('startSession', () => {
  it('refuses until the note taker is set up, before any row', async () => {
    const s = setup({ ready: false });
    await expect(start(s.deps)).rejects.toMatchObject({ code: 'not_set_up' });
    expect(s.tables.notetaker_sessions).toEqual([]);
    expect(s.vexa).not.toHaveBeenCalled();
  });

  it('sends a bot with the bot name and keeps its meeting id', async () => {
    const s = setup();
    const row = await start(s.deps);
    expect(row.vexa_meeting_id).toBe(42);
    expect(row.status).toBe('requested');
    const [url, init] = s.vexa.mock.calls[0];
    expect(url).toBe('https://vexa.example.com/bots');
    expect(JSON.parse(String(init?.body))).toMatchObject({
      native_meeting_id: 'abc-defg-hij',
      bot_name: 'Taamul notes',
    });
  });

  it('refuses a second bot on a live meeting code', async () => {
    const s = setup();
    await start(s.deps);
    await expect(start(s.deps)).rejects.toMatchObject({
      code: 'already_there',
    });
    expect(s.vexa).toHaveBeenCalledTimes(1);
  });

  describe('a bot of this install already in the meeting (Vexa 409)', () => {
    const CODE = 'abc-defg-hij';
    const hoursAgo = (h: number) =>
      new Date(Date.now() - h * 3_600_000).toISOString();
    /** An earlier session for the same code, ended (a first try that
     *  timed out although Vexa sent the bot). */
    const earlier = (
      tables: ReturnType<typeof setup>['tables'],
      over: Row = {}
    ) =>
      tables.notetaker_sessions.push({
        id: `old-${tables.notetaker_sessions.length}`,
        account_id: ACCT,
        requested_by: 'u1',
        native_meeting_id: CODE,
        status: 'failed',
        status_detail: 'vexa_unreachable',
        vexa_meeting_id: null,
        created_at: hoursAgo(1),
        ...over,
      });
    const startAs = (
      deps: Parameters<typeof startSession>[0],
      userId: string
    ) =>
      startSession(deps, {
        accountId: ACCT,
        userId,
        code: CODE,
        title: null,
        contactId: null,
      });
    const conflict = () => new Response('{}', { status: 409 });
    const mine = (tables: ReturnType<typeof setup>['tables']) =>
      tables.notetaker_sessions[tables.notetaker_sessions.length - 1];

    it('refuses someone else in the workspace, and never reads by the code', async () => {
      const s = setup();
      earlier(s.tables); // u1's bot, in the meeting
      s.vexa.mockResolvedValueOnce(conflict());
      await expect(startAs(s.deps, 'u2')).rejects.toMatchObject({
        code: 'already_taken',
        status: 409,
      });
      const row = mine(s.tables);
      expect(row).toMatchObject({
        requested_by: 'u2',
        status: 'failed',
        status_detail: 'already_there',
      });
      expect(row.ended_at).toBeTruthy();

      const calls = s.vexa.mock.calls.length;
      await refreshSession(s.deps, row as unknown as SessionRow);
      await refreshLiveSessions(s.deps);
      expect(s.vexa).toHaveBeenCalledTimes(calls);
      expect(row.transcript).toBeNull();
    });

    it('a second press by the refused person is refused too', async () => {
      const s = setup();
      s.vexa.mockResolvedValueOnce(conflict());
      await expect(startAs(s.deps, 'u2')).rejects.toMatchObject({
        code: 'already_taken',
      });
      s.vexa.mockResolvedValueOnce(conflict());
      await expect(startAs(s.deps, 'u2')).rejects.toMatchObject({
        code: 'already_taken',
      });
    });

    it('adopts the bot for its own sender, within the give-up window', async () => {
      const s = setup();
      earlier(s.tables);
      s.vexa.mockResolvedValueOnce(conflict());
      const row = await startAs(s.deps, 'u1');
      expect(row).toMatchObject({
        status: 'joining',
        status_detail: 'already_there',
      });
      s.vexa.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 7,
            status: 'active',
            segments: [{ start: 0, end: 1, text: 'hello' }],
          }),
          { status: 200 }
        )
      );
      const next = await refreshSession(s.deps, row);
      expect(s.vexa.mock.calls[1][0]).toBe(
        `https://vexa.example.com/transcripts/google_meet/${CODE}`
      );
      expect(next.vexa_meeting_id).toBe(7);
    });

    it('refuses its sender once the earlier session is past the window', async () => {
      const s = setup();
      earlier(s.tables, { created_at: hoursAgo(7) });
      s.vexa.mockResolvedValueOnce(conflict());
      await expect(startAs(s.deps, 'u1')).rejects.toMatchObject({
        code: 'already_taken',
      });
      expect(mine(s.tables).status).toBe('failed');
    });

    it('refuses the same person whose earlier session is in another workspace', async () => {
      const s = setup();
      earlier(s.tables, { account_id: 'acct-2' });
      s.vexa.mockResolvedValueOnce(conflict());
      await expect(startAs(s.deps, 'u1')).rejects.toMatchObject({
        code: 'already_taken',
      });
      expect(mine(s.tables).status).toBe('failed');
    });
  });

  it('marks the session failed when Vexa refuses the key', async () => {
    const s = setup();
    s.vexa.mockResolvedValueOnce(new Response('{}', { status: 401 }));
    await expect(start(s.deps)).rejects.toBeInstanceOf(NotetakerError);
    expect(s.tables.notetaker_sessions[0]).toMatchObject({
      status: 'failed',
      status_detail: 'vexa_unauthorized',
    });
  });
});

describe('refresh and notes', () => {
  it('saves the transcript when the meeting ends and writes the notes once', async () => {
    const s = setup();
    const row = await start(s.deps);
    s.vexa.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 42,
          status: 'completed',
          segments: [{ start: 1, end: 2, speaker: 'Ali', text: 'We agree.' }],
        }),
        { status: 200 }
      )
    );
    const done = await refreshSession(s.deps, row);
    expect(s.vexa.mock.calls[1][0]).toBe(
      'https://vexa.example.com/transcripts/by-id/42'
    );
    expect(done.status).toBe('completed');
    expect(done.notes_status).toBe('ready');
    const stored = s.tables.notetaker_sessions[0];
    expect(stored.transcript).toEqual([
      { start: 1, end: 2, speaker: 'Ali', text: 'We agree.' },
    ]);
    expect(stored.ended_at).toBeTruthy();
    expect(stored.notes).toMatchObject({ summary: 'Done.', key_points: ['A'] });
    expect(s.tables.ai_usage_log[0]).toMatchObject({ mode: 'meeting_notes' });
    // Already written: a second pass writes nothing.
    await writeNotesFor(s.deps, stored as unknown as SessionRow);
    expect(s.writeNotes).toHaveBeenCalledTimes(1);
  });

  it('a meeting with no speech gets no notes, and no AI call', async () => {
    const s = setup();
    const row = await start(s.deps);
    s.vexa.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'completed', segments: [] }), {
        status: 200,
      })
    );
    const done = await refreshSession(s.deps, row);
    expect(done.notes_status).toBe('empty');
    expect(s.writeNotes).not.toHaveBeenCalled();
  });

  it('records why notes could not be written', async () => {
    const s = setup();
    const row = {
      ...(await start(s.deps)),
      status: 'completed' as const,
      transcript: [{ start: 0, end: 1, speaker: null, text: 'hi' }],
    };
    s.tables.notetaker_sessions[0].status = 'completed';
    const out = await writeNotesFor(
      { ...s.deps, aiConfig: async () => null },
      row
    );
    expect(out.notes_status).toBe('failed');
    expect(out.notes_error).toBe('ai_not_set_up');
  });

  it('keeps a live session as it is when Vexa cannot be reached', async () => {
    const s = setup();
    const row = await start(s.deps);
    s.vexa.mockRejectedValueOnce(new TypeError('fetch failed'));
    const out = await refreshSession(s.deps, row);
    expect(out.status).toBe('requested');
    expect(out.status_detail).toBe('vexa_unreachable');
  });

  it('stop takes the bot out', async () => {
    const s = setup();
    const row = await start(s.deps);
    s.vexa.mockResolvedValueOnce(
      new Response('{"status":"stopping"}', { status: 200 })
    );
    const out = await stopSession(s.deps, row);
    expect(out.status).toBe('stopping');
    expect(s.vexa.mock.calls[1][1]?.method).toBe('DELETE');
  });
});

describe('refreshLiveSessions', () => {
  beforeEach(() => vi.spyOn(console, 'error').mockImplementation(() => {}));

  it('gives up on a session live for too long', async () => {
    const s = setup();
    await start(s.deps);
    s.tables.notetaker_sessions[0].created_at = new Date(
      Date.now() - 7 * 3_600_000
    ).toISOString();
    const out = await refreshLiveSessions(s.deps);
    expect(out).toMatchObject({ checked: 1, failed: 1 });
    expect(s.tables.notetaker_sessions[0]).toMatchObject({
      status: 'failed',
      status_detail: 'timed_out',
    });
  });

  /** A notes claim left by a run that died 20 minutes ago. */
  const staleClaim = (s: ReturnType<typeof setup>) => {
    s.tables.notetaker_sessions.push({
      id: 'stale',
      account_id: ACCT,
      requested_by: 'u1',
      native_meeting_id: 'abc-defg-hij',
      status: 'completed',
      transcript: [{ start: 0, end: 1, speaker: null, text: 'ok' }],
      notes_status: 'pending',
      notes_error: null,
      created_at: new Date(Date.now() - 3_600_000).toISOString(),
      updated_at: new Date(Date.now() - 20 * 60_000).toISOString(),
      ended_at: new Date(Date.now() - 30 * 60_000).toISOString(),
    });
    return s.tables.notetaker_sessions[s.tables.notetaker_sessions.length - 1];
  };

  it('frees a stale notes claim and writes the notes once', async () => {
    const s = setup();
    const row = staleClaim(s);
    await refreshLiveSessions(s.deps);
    expect(s.writeNotes).toHaveBeenCalledTimes(1);
    expect(row.notes_status).toBe('ready');
  });

  it('writes nothing when another run freed the claim first', async () => {
    const s = setup();
    const row = staleClaim(s);
    // Another run frees and re-claims it between this run's read and its
    // own freeing update: the claim is fresh again when the update runs.
    const from = s.deps.admin.from.bind(s.deps.admin);
    const admin = {
      from: (t: string) => {
        const q = from(t) as unknown as Record<string, unknown>;
        const up = q.update as (p: Row) => unknown;
        q.update = (p: Row) => {
          if (p.notes_error === 'interrupted')
            row.updated_at = new Date().toISOString();
          return up(p);
        };
        return q;
      },
    } as unknown as SupabaseClient;
    await refreshLiveSessions({ ...s.deps, admin });
    expect(s.writeNotes).not.toHaveBeenCalled();
    expect(row.notes_status).toBe('pending');
  });

  it('finishes sessions whose meeting ended', async () => {
    const s = setup();
    await start(s.deps);
    s.vexa.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: 'completed',
          segments: [{ start: 0, end: 1, text: 'ok' }],
        }),
        { status: 200 }
      )
    );
    const out = await refreshLiveSessions(s.deps);
    expect(out).toMatchObject({ checked: 1, finished: 1 });
    expect(s.tables.notetaker_sessions[0].notes_status).toBe('ready');
  });
});

describe('a start that never answered (the `sending` mark)', () => {
  const CODE = 'abc-defg-hij';
  const conflict = () => new Response('{}', { status: 409 });
  const startAs = (deps: Parameters<typeof startSession>[0], userId: string) =>
    startSession(deps, {
      accountId: ACCT,
      userId,
      code: CODE,
      title: null,
      contactId: null,
    });
  /** The same client, except that ending a row as failed errors. */
  const failedWriteDown = (db: SupabaseClient): SupabaseClient =>
    ({
      from: (table: string) => {
        const q = db.from(table) as unknown as Record<string, unknown>;
        const update = q.update as (p: Row) => unknown;
        q.update = (p: Row) =>
          p.status === 'failed'
            ? { eq: async () => ({ error: { message: 'down' } }) }
            : update(p);
        return q;
      },
    }) as unknown as SupabaseClient;
  const later = (ms: number) => () => new Date(Date.now() + ms);
  const only = (s: ReturnType<typeof setup>) =>
    s.tables.notetaker_sessions[0] as unknown as SessionRow;

  it('is cleared once Vexa takes the request', async () => {
    const s = setup();
    const row = await startAs(s.deps, 'u1');
    expect(row.status_detail).toBeNull();
    expect(only(s)).toMatchObject({ status_detail: null, vexa_meeting_id: 42 });
  });

  it('keeps a refusal that could not be written from reading or stopping by the code', async () => {
    const s = setup();
    s.vexa.mockResolvedValueOnce(conflict());
    await expect(
      startAs({ ...s.deps, admin: failedWriteDown(s.deps.admin) }, 'u2')
    ).rejects.toMatchObject({ code: 'already_taken' });
    // The refusal was lost: the row is still live, and still marked.
    expect(only(s)).toMatchObject({
      status: 'requested',
      status_detail: 'sending',
    });
    expect(s.vexa).toHaveBeenCalledTimes(1);

    // While its start could still be running it is left alone.
    expect(await refreshSession(s.deps, only(s))).toMatchObject({
      status: 'requested',
    });
    expect(await stopSession(s.deps, only(s))).toMatchObject({
      status: 'requested',
    });
    // After that it ends, and Vexa was never asked by the meeting code.
    const late = { ...s.deps, now: later(2 * 60_000) };
    expect(await refreshSession(late, only(s))).toMatchObject({
      status: 'failed',
      status_detail: 'interrupted',
    });
    expect(only(s).transcript ?? null).toBeNull();
    expect(s.vexa).toHaveBeenCalledTimes(1);

    // A second press is refused again: the lost refusal is no earlier try.
    s.vexa.mockResolvedValueOnce(conflict());
    await expect(startAs(s.deps, 'u2')).rejects.toMatchObject({
      code: 'already_taken',
    });
    expect(s.tables.notetaker_sessions[1]).toMatchObject({
      status: 'failed',
      status_detail: 'already_there',
    });
  });

  it('ends an abandoned row on Stop without telling Vexa', async () => {
    const s = setup();
    s.vexa.mockResolvedValueOnce(conflict());
    await expect(
      startAs({ ...s.deps, admin: failedWriteDown(s.deps.admin) }, 'u2')
    ).rejects.toMatchObject({ code: 'already_taken' });
    const late = { ...s.deps, now: later(2 * 60_000) };
    expect(await stopSession(late, only(s))).toMatchObject({
      status: 'failed',
      status_detail: 'interrupted',
    });
    expect(s.vexa).toHaveBeenCalledTimes(1);
  });
});
