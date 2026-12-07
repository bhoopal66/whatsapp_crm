import { describe, expect, it, vi } from 'vitest';

import {
  cardErrorKey,
  confirmCard,
  confirmPendingAction,
  dismissCard,
  reviseCard,
  type PendingCard,
} from './client';

const CHAT = '44444444-4444-4444-8444-444444444444';
const card: PendingCard = {
  status: 'pending',
  pendingId: '33333333-3333-4333-8333-333333333333',
  nonce: 'abcdef0123456789abcd',
  tool: 'chat_add_note',
  args: { conversationId: CHAT, body: 'x' },
  view: { kind: 'note', body: 'x' },
  why: '',
};

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>;

const reply = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status });

describe('the card confirmation flow', () => {
  it('revise sends the old pending id and nonce with the edited args', async () => {
    const f = vi.fn<Fetcher>(async () =>
      reply(200, { pendingId: 'p2', nonce: 'n2' })
    );
    const edited = { conversationId: CHAT, body: 'y' };
    expect(await reviseCard('/r', card, edited, f)).toEqual({
      ok: true,
      pendingId: 'p2',
      nonce: 'n2',
    });
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({
      pendingId: card.pendingId,
      nonce: card.nonce,
      tool: card.tool,
      args: edited,
    });
    const refused = vi.fn<Fetcher>(async () =>
      reply(400, { code: 'not_editable' })
    );
    expect(await reviseCard('/r', card, edited, refused)).toEqual({
      ok: false,
      code: 'not_editable',
    });
    expect(cardErrorKey('not_editable')).toBe('invalid');
  });

  it('hands back the run answer result, and none when absent', async () => {
    const result = { itemIds: ['i'], replaced: false, replaceError: null };
    const f = vi.fn<Fetcher>(async (url) =>
      url.includes('/pending/')
        ? reply(200, { ok: true })
        : reply(200, { ok: true, result })
    );
    expect(await confirmPendingAction('/run', card, f)).toEqual({
      ok: true,
      result,
    });
    const bare = vi.fn<Fetcher>(async () => new Response('not json'));
    expect(await confirmPendingAction('/run', card, bare)).toEqual({
      ok: true,
    });
  });

  it('runs through the panel own route, the case page one', async () => {
    const f = vi.fn<Fetcher>(async () => reply(200, { ok: true }));
    const run = '/api/assist/case/55555555-5555-4555-8555-555555555555/run';
    expect(await confirmPendingAction(run, card, f)).toEqual({ ok: true });
    expect(f.mock.calls.map((c) => c[0])).toEqual([
      `/api/assist/pending/${card.pendingId}`,
      run,
    ]);
  });

  it('confirms, then runs exactly what the card carried', async () => {
    const f = vi.fn<Fetcher>(async () => reply(200, { ok: true }));
    expect(await confirmCard(CHAT, card, f)).toEqual({ ok: true });
    expect(f.mock.calls.map((c) => c[0])).toEqual([
      `/api/assist/pending/${card.pendingId}`,
      `/api/assist/chat/${CHAT}/run`,
    ]);
    expect(JSON.parse(String(f.mock.calls[0][1]?.body))).toEqual({
      decision: 'confirm',
      nonce: card.nonce,
    });
    expect(JSON.parse(String(f.mock.calls[1][1]?.body))).toEqual({
      pendingId: card.pendingId,
      tool: card.tool,
      args: card.args,
    });
  });

  it('never runs when the confirmation is refused', async () => {
    const f = vi.fn(async () => reply(409, { error: 'EXPIRED' }));
    expect(await confirmCard(CHAT, card, f)).toEqual({
      ok: false,
      step: 'confirm',
      code: 'EXPIRED',
    });
    expect(f).toHaveBeenCalledTimes(1);
  });

  it('reports a refused run', async () => {
    const f = vi
      .fn()
      .mockResolvedValueOnce(reply(200, { ok: true }))
      .mockResolvedValueOnce(reply(409, { code: 'refused' }));
    expect(await confirmCard(CHAT, card, f)).toEqual({
      ok: false,
      step: 'run',
      code: 'refused',
    });
  });

  it('a network failure is a failure, not a success', async () => {
    const f = vi.fn(async () => {
      throw new Error('offline');
    });
    expect(await confirmCard(CHAT, card, f)).toEqual({
      ok: false,
      step: 'confirm',
      code: 'network',
    });
  });

  it('dismiss denies the pending action and never runs it', async () => {
    const f = vi.fn<Fetcher>(async () => reply(200));
    await dismissCard(card, f);
    expect(f).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(f.mock.calls[0][1]?.body)).decision).toBe('deny');
  });

  it('words each refusal', () => {
    expect(cardErrorKey('EXPIRED')).toBe('expired');
    expect(cardErrorKey('HASH_MISMATCH')).toBe('changed');
    expect(cardErrorKey('PENDING_CAP')).toBe('busy');
    expect(cardErrorKey('personal_chat')).toBe('refused');
    expect(cardErrorKey('whatever')).toBe('failed');
  });
});
