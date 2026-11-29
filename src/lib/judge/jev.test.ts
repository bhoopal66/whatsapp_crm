import { describe, expect, it, vi } from 'vitest';

import { makeSim } from '@/lib/typesafe/test-helpers';
import { DEFAULT_CONFIG } from '@/lib/typesafe/config';

import { createJevPort, jevPort, readJevConfig } from './jev';
import { kindQuestion, legibleQuestion, urgencyQuestion } from './questions';
import { leaks, PII_TEXT } from './test-fixtures';
import { maskClip } from './mask';

const ACCOUNT = '00000000-0000-4000-8000-0000000000a1';
const config = { ...DEFAULT_CONFIG, timeoutMs: 200, maxRetries: 1 };
const QUESTIONS = {
  j1_kind: kindQuestion(),
  j7_legible: legibleQuestion(),
  j10_urgency: urgencyQuestion(),
};

describe('readJevConfig', () => {
  it('is off unless JEV_ENABLED and a key are set', () => {
    expect(readJevConfig({})).toEqual({ ok: false, reason: 'disabled' });
    expect(readJevConfig({ JEV_ENABLED: 'true' })).toEqual({
      ok: false,
      reason: 'no_key',
    });
    expect(jevPort({})).toBeNull();
  });

  it('reuses the install TypeSafe key when JEV_API_KEY is unset', () => {
    // the install's own TypeSafe rules still apply (a hash key with its key)
    const HK = { TS_LOG_HASH_KEY: 'h'.repeat(32) };
    const c = readJevConfig({
      JEV_ENABLED: 'true',
      TYPESAFE_API_KEY: 'ts-key',
      ...HK,
    });
    expect(c.ok && c.apiKey).toBe('ts-key');
    const d = readJevConfig({
      JEV_ENABLED: 'true',
      TYPESAFE_API_KEY: 'ts-key',
      JEV_API_KEY: 'jev-key',
      ...HK,
    });
    expect(d.ok && d.apiKey).toBe('jev-key');
  });

  it('2 s per attempt, one retry; the base URL cannot be redirected', () => {
    const c = readJevConfig({ JEV_ENABLED: '1', JEV_API_KEY: 'k' });
    expect(c.ok && [c.config.timeoutMs, c.config.maxRetries]).toEqual([
      2000, 1,
    ]);
    expect(
      readJevConfig({
        JEV_ENABLED: '1',
        JEV_API_KEY: 'k',
        JEV_BASE_URL: 'https://evil.example',
      })
    ).toEqual({ ok: false, reason: 'base_url' });
    expect(
      readJevConfig({
        JEV_ENABLED: '1',
        JEV_API_KEY: 'k',
        JEV_BASE_URL: 'https://api.typesafe.ai/',
      }).ok
    ).toBe(true);
    expect(
      readJevConfig({ JEV_ENABLED: '1', JEV_API_KEY: 'k', JEV_TIMEOUT_MS: '0' })
    ).toEqual({ ok: false, reason: 'invalid' });
  });
});

describe('createJevPort', () => {
  it('answers typed values from the real SDK', async () => {
    const sim = makeSim(() => ({
      answers: {
        j1_kind: { choice: 'pending_doc', confidence: 0.9 },
        j7_legible: 0.93,
        j10_urgency: { score: 2, confidence: 0.8 },
      },
    }));
    const transfer = vi.fn(async () => true);
    const port = createJevPort({
      config,
      apiKey: 'k',
      fetch: sim.fetch,
      transfer,
    });
    const res = await port.ask({ upload: { text: 'hello' } }, QUESTIONS, {
      accountId: ACCOUNT,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.answers.j1_kind).toMatchObject({
      type: 'choice',
      choice: 'pending_doc',
    });
    expect(res.answers.j7_legible).toEqual({ type: 'noul', p: 0.93 });
    expect(res.answers.j10_urgency).toMatchObject({ type: 'score', score: 2 });
    // logged in the transfer register first, as typesafe / desk_judge
    expect(transfer).toHaveBeenCalledWith(
      expect.objectContaining({
        accountId: ACCOUNT,
        destination: 'typesafe',
        purpose: 'desk_judge',
      })
    );
  });

  it('no transfer basis: refused with NO outbound request', async () => {
    const sim = makeSim();
    const port = createJevPort({
      config,
      apiKey: 'k',
      fetch: sim.fetch,
      transfer: async () => false,
    });
    const res = await port.ask({ upload: { text: 'x' } }, QUESTIONS, {
      accountId: ACCOUNT,
    });
    expect(res).toMatchObject({ ok: false, errorCode: 'TRANSFER_REFUSED' });
    expect(sim.calls).toHaveLength(0);
  });

  it('times out after one retry and gives no answers', async () => {
    const sim = makeSim(() => 'hang');
    const port = createJevPort({
      config,
      apiKey: 'k',
      fetch: sim.fetch,
      transfer: async () => true,
    });
    const res = await port.ask({ upload: { text: 'x' } }, QUESTIONS, {
      accountId: ACCOUNT,
    });
    expect(res).toMatchObject({ ok: false, errorCode: 'TIMEOUT' });
    expect(sim.calls).toHaveLength(2);
  });

  it('a workspace outside TS_ACCOUNT_IDS is never sent', async () => {
    const sim = makeSim();
    const port = createJevPort({
      config: { ...config, accounts: ['00000000-0000-4000-8000-00000000ffff'] },
      apiKey: 'k',
      fetch: sim.fetch,
      transfer: async () => true,
    });
    const res = await port.ask({ x: 'y' }, QUESTIONS, { accountId: ACCOUNT });
    expect(res).toMatchObject({ ok: false, errorCode: 'NOT_CONFIGURED' });
    expect(sim.calls).toHaveLength(0);
  });

  it('the wire payload carries no masked identifier', async () => {
    const sim = makeSim();
    const port = createJevPort({
      config,
      apiKey: 'k',
      fetch: sim.fetch,
      transfer: async () => true,
    });
    await port.ask(
      {
        upload: {
          text: maskClip(PII_TEXT, 1500),
          note: maskClip(PII_TEXT, 600),
        },
      },
      QUESTIONS,
      { accountId: ACCOUNT }
    );
    expect(sim.calls).toHaveLength(1);
    expect(leaks(sim.calls[0]!.raw)).toEqual([]);
  });
});
