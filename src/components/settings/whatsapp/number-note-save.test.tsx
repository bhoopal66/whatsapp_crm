import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactNode } from 'react';

// Saving the note on a number (465): what is sent, and what the page shows
// from then on.
vi.mock('react', async (importOriginal) => {
  const { mockReact } = await import('@/test/hook-renderer');
  return mockReact(await importOriginal<typeof import('react')>());
});
vi.mock('next-intl', () => ({ useTranslations: () => (k: string) => k }));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

import { toast } from 'sonner';

import { findElements, render, resetHooks, settle } from '@/test/hook-renderer';

import { NumberNote } from './number-note';
import { useNumberHub } from './use-number-hub';

afterEach(() => vi.unstubAllGlobals());

describe('NumberNote', () => {
  const onSave = vi.fn<(note: string | null) => Promise<boolean>>(
    async () => true
  );
  const view = (note: string | null) =>
    render(() => NumberNote({ name: 'Sales line', note, onSave }));
  const find = (tree: ReactNode, prop: string) =>
    findElements(tree, (el) => typeof el.props[prop] === 'function')[0];
  const open = (note: string | null) =>
    (find(view(note), 'onClick').props.onClick as () => void)();
  const type = (note: string | null, value: string) =>
    (
      find(view(note), 'onChange').props.onChange as (e: {
        target: { value: string };
      }) => void
    )({ target: { value } });
  const submit = async (note: string | null) => {
    (
      find(view(note), 'onSubmit').props.onSubmit as (e: {
        preventDefault: () => void;
      }) => void
    )({ preventDefault: () => {} });
    await settle();
  };
  const editing = (note: string | null) => !!find(view(note), 'onSubmit');

  beforeEach(() => {
    resetHooks();
    onSave.mockClear();
    vi.stubGlobal('document', { activeElement: null, body: {} });
  });

  it('saves what was typed as one tidy line, and null for nothing', async () => {
    open(null);
    type(null, '  Phone 3,  blue case ');
    await submit(null);
    open('Phone 3, blue case');
    type('Phone 3, blue case', ' ');
    await submit('Phone 3, blue case');
    expect(onSave.mock.calls).toEqual([['Phone 3, blue case'], [null]]);
    expect(editing(null)).toBe(false);
  });

  it("leaves a colleague's newer note alone when nothing was changed", async () => {
    open('Phone 3');
    await submit('Phone 5');
    expect(onSave).not.toHaveBeenCalled();
    expect(editing('Phone 5')).toBe(false);
  });

  it('keeps what was typed when it could not be saved', async () => {
    onSave.mockResolvedValueOnce(false);
    open(null);
    type(null, 'Phone 3');
    await submit(null);
    expect(find(view(null), 'onChange').props.value).toBe('Phone 3');
  });
});

describe('useNumberHub', () => {
  type Reply = { status: number; body: unknown };
  const sent: Array<[string, unknown]> = [];
  let answers: Record<string, () => Reply | Promise<Reply>>;
  const never = () => new Promise<Reply>(() => {});
  const automatic = (note: string | null): Reply => ({
    status: 200,
    body: { configured: true, number: { id: 'auto', note } },
  });
  const hub = () => render(() => useNumberHub());

  beforeEach(() => {
    resetHooks();
    vi.clearAllMocks();
    sent.length = 0;
    answers = {
      '/api/whatsapp/channels': () => ({
        status: 200,
        body: {
          channels: [
            { id: 'n1', provider: 'openwa', label: 'Sales line', note: null },
            { id: 'n2', provider: 'openwa', label: 'Support', note: 'Phone 1' },
          ],
        },
      }),
      '/api/staff-alerts/number': () => automatic('Phone 6'),
    };
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      const change = init?.method === 'PATCH';
      if (change) sent.push([url, JSON.parse(String(init?.body))]);
      const reply = await (
        answers[change ? `PATCH ${url}` : url] ??
        (() => ({ status: 200, body: {} }))
      )();
      return {
        ok: reply.status < 300,
        status: reply.status,
        json: async () => reply.body,
      };
    });
  });

  it("shows a company number's note the moment it is saved", async () => {
    hub();
    await settle();
    const [row] = hub().numbers!;
    // What the page reads back afterwards has not come yet.
    answers['/api/whatsapp/channels'] = never;
    expect(await hub().patch(row, { note: 'Phone 3' })).toBe('saved');
    expect(sent).toEqual([['/api/whatsapp/channels/n1', { note: 'Phone 3' }]]);
    expect(hub().numbers!.map((n) => n.note)).toEqual(['Phone 3', 'Phone 1']);
    expect(await hub().patch(row, { note: null })).toBe('saved');
    expect(hub().numbers![0].note).toBeNull();
  });

  it("keeps the automatic number's new note when an older read comes in late", async () => {
    hub();
    await settle();
    expect(hub().automation?.number?.note).toBe('Phone 6');
    let late: (reply: Reply) => void = () => {};
    answers['/api/staff-alerts/number'] = () =>
      new Promise((resolve) => (late = resolve));
    void hub().loadExtras();
    await settle();
    const older = late;

    answers['PATCH /api/staff-alerts/number'] = () => automatic('Phone 7');
    expect(await hub().noteAutomation('Phone 7')).toBe(true);
    expect(sent).toEqual([['/api/staff-alerts/number', { note: 'Phone 7' }]]);
    older(automatic('Phone 6'));
    await settle();
    expect(hub().automation?.number?.note).toBe('Phone 7');
  });

  it('says why the automatic number’s note was not saved', async () => {
    hub();
    await settle();
    answers['PATCH /api/staff-alerts/number'] = () => ({
      status: 500,
      body: { error: 'Failed to save the choice' },
    });
    expect(await hub().noteAutomation('Phone 7')).toBe(false);
    expect(toast.error).toHaveBeenCalledWith('Failed to save the choice');
    expect(hub().automation?.number?.note).toBe('Phone 6');
  });
});
