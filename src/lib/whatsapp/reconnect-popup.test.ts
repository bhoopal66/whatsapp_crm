import { describe, expect, it } from 'vitest';

import type { Notification } from '@/types';

import type { SupabaseClient } from '@supabase/supabase-js';

import {
  RECONNECT_GATE_START,
  RECONNECT_HREF,
  applyReminderChange,
  clearReconnectReminders,
  gateNumberState,
  onMyWhatsAppTab,
  readWanted,
  reconnectCallBusy,
  reconnectGate,
  reconnectHeldBack,
  reconnectPopup,
  reminderNumberName,
  remindersAnswered,
  trappedFocusIndex,
  type ReconnectGate,
  type ReconnectGateEvent,
  type ReconnectPopupContext,
} from './reconnect-popup';

const ACC = 'acc-1';

function reminder(
  id: string,
  created_at: string,
  over: Partial<Notification> = {}
): Notification {
  return {
    id,
    account_id: ACC,
    user_id: 'u-1',
    type: 'whatsapp_reconnect_reminder',
    title: 'Reconnect your WhatsApp Sales (…4567)',
    body: 'Your WhatsApp (Sales (…4567)) is disconnected.',
    meta: { personal: true, config_id: 'cfg-1', slot: '2026-12-04T10' },
    created_at,
    ...over,
  };
}

const ctx = (over: Partial<ReconnectPopupContext> = {}) => ({
  activeWorkspaceId: ACC,
  pathname: '/inbox',
  tab: null,
  callActive: false,
  numberState: 'down' as const,
  ...over,
});

describe('reconnectPopup', () => {
  it('shows the newest unread reminder of the active workspace', () => {
    const rows = [
      reminder('a', '2026-12-03T06:00:00Z'),
      reminder('c', '2026-12-04T11:00:00Z'),
      reminder('b', '2026-12-04T06:00:00Z'),
    ];
    expect(reconnectPopup(rows, ctx())?.id).toBe('c');
  });

  it('breaks a created_at tie by id, as the bell does', () => {
    const rows = [
      reminder('a', '2026-12-04T06:00:00Z'),
      reminder('b', '2026-12-04T06:00:00Z'),
    ];
    expect(reconnectPopup(rows, ctx())?.id).toBe('b');
  });

  it('skips read reminders, other types and other workspaces', () => {
    const rows = [
      reminder('read', '2026-12-04T11:00:00Z', {
        read_at: '2026-12-04T11:05Z',
      }),
      reminder('other-ws', '2026-12-04T12:00:00Z', { account_id: 'acc-2' }),
      reminder('bell', '2026-12-04T13:00:00Z', {
        type: 'channel_disconnected',
      }),
    ];
    expect(reconnectPopup(rows, ctx())).toBeNull();
    expect(reconnectPopup(rows, ctx({ activeWorkspaceId: 'acc-2' }))?.id).toBe(
      'other-ws'
    );
  });

  it('shows nothing without an active workspace', () => {
    const rows = [reminder('a', '2026-12-04T06:00:00Z')];
    expect(reconnectPopup(rows, ctx({ activeWorkspaceId: null }))).toBeNull();
  });

  it('stays away from Settings → Profile, where the card is', () => {
    const rows = [reminder('a', '2026-12-04T06:00:00Z')];
    expect(
      reconnectPopup(rows, ctx({ pathname: '/settings', tab: 'profile' }))
    ).toBeNull();
    // Any other settings section still gets it.
    expect(
      reconnectPopup(rows, ctx({ pathname: '/settings', tab: 'whatsapp' }))?.id
    ).toBe('a');
  });

  it('waits for the number, hides once it is linked, reminds when unknown', () => {
    const rows = [reminder('a', '2026-12-04T06:00:00Z')];
    expect(reconnectPopup(rows, ctx({ numberState: 'checking' }))).toBeNull();
    expect(reconnectPopup(rows, ctx({ numberState: 'linked' }))).toBeNull();
    expect(reconnectPopup(rows, ctx({ numberState: 'unknown' }))?.id).toBe('a');
  });

  it('waits out a call: never over the in-call panel', () => {
    const rows = [reminder('a', '2026-12-04T06:00:00Z')];
    expect(reconnectPopup(rows, ctx({ callActive: true }))).toBeNull();
    expect(
      reconnectHeldBack({ pathname: '/inbox', tab: null, callActive: true })
    ).toBe(true);
    // The call ended: it shows.
    expect(reconnectPopup(rows, ctx({ callActive: false }))?.id).toBe('a');
  });
});

describe('reconnectGate', () => {
  const rows = [reminder('a', '2026-12-04T06:00:00Z')];
  const run = (gate: ReconnectGate, ...events: ReconnectGateEvent[]) =>
    events.reduce(reconnectGate, gate);
  const shown = (
    gate: ReconnectGate,
    over: Partial<ReconnectPopupContext> = {}
  ) =>
    reconnectPopup(
      rows,
      ctx({ ...over, numberState: gateNumberState(gate, 'a') })
    )?.id ?? null;
  const PROFILE = { pathname: '/settings', tab: 'profile' };

  it('reads once per reminder, then shows on that read', () => {
    const want = readWanted(RECONNECT_GATE_START, 'a', false);
    expect(want).toEqual({ reminderId: 'a', round: 0 });
    expect(shown(RECONNECT_GATE_START)).toBeNull();
    const gate = run(RECONNECT_GATE_START, {
      type: 'read',
      ...want!,
      state: 'down',
    });
    expect(shown(gate)).toBe('a');
    expect(readWanted(gate, 'a', false)).toBeNull();
    // A newer reminder asks again.
    expect(readWanted(gate, 'b', false)).toEqual({
      reminderId: 'b',
      round: 0,
    });
  });

  it('shown → profile tab → relinked → leaving the tab does not show it', () => {
    // Shown at 10:00 on a read of "down".
    let gate = run(RECONNECT_GATE_START, {
      type: 'read',
      reminderId: 'a',
      round: 0,
      state: 'down',
    });
    expect(shown(gate)).toBe('a');
    // The push opens Settings → Profile: held back, nothing is read.
    gate = run(gate, { type: 'held', held: true });
    expect(shown(gate, PROFILE)).toBeNull();
    expect(readWanted(gate, 'a', true)).toBeNull();
    // They scan the QR there (the bell's mark-read is lost), then leave
    // for the inbox: the old "down" no longer counts.
    gate = run(gate, { type: 'held', held: false });
    expect(shown(gate)).toBeNull();
    const want = readWanted(gate, 'a', false);
    expect(want).toEqual({ reminderId: 'a', round: 1 });
    gate = run(gate, { type: 'read', ...want!, state: 'linked' });
    expect(shown(gate)).toBeNull();
  });

  it('ignores a read that started before a hold', () => {
    let gate = run(RECONNECT_GATE_START, { type: 'held', held: true });
    gate = run(gate, { type: 'held', held: false });
    // Round 0's read lands after the hold: it answers for a moment gone.
    gate = run(gate, {
      type: 'read',
      reminderId: 'a',
      round: 0,
      state: 'down',
    });
    expect(shown(gate)).toBeNull();
    expect(readWanted(gate, 'a', false)).toEqual({
      reminderId: 'a',
      round: 1,
    });
  });

  it('re-reads after a call, too, and shows on a fresh "down"', () => {
    let gate = run(RECONNECT_GATE_START, {
      type: 'read',
      reminderId: 'a',
      round: 0,
      state: 'down',
    });
    gate = run(gate, { type: 'held', held: true });
    expect(shown(gate, { callActive: true })).toBeNull();
    gate = run(gate, { type: 'held', held: false });
    expect(shown(gate)).toBeNull();
    gate = run(gate, {
      type: 'read',
      reminderId: 'a',
      round: 1,
      state: 'down',
    });
    expect(shown(gate)).toBe('a');
  });

  it('starts no read while held, even before the gate hears of it', () => {
    expect(readWanted(RECONNECT_GATE_START, 'a', true)).toBeNull();
    expect(readWanted(RECONNECT_GATE_START, null, false)).toBeNull();
  });

  it('a repeated hold is one round', () => {
    const once = run(RECONNECT_GATE_START, { type: 'held', held: true });
    expect(run(once, { type: 'held', held: true })).toBe(once);
    expect(once.round).toBe(1);
  });
});

describe('trappedFocusIndex', () => {
  it('goes round the buttons both ways, starting from the card', () => {
    // From the card itself (or outside it): first, or last going back.
    expect(trappedFocusIndex(2, -1, false)).toBe(0);
    expect(trappedFocusIndex(2, -1, true)).toBe(1);
    expect(trappedFocusIndex(2, 0, false)).toBe(1);
    expect(trappedFocusIndex(2, 1, false)).toBe(0);
    expect(trappedFocusIndex(2, 0, true)).toBe(1);
    expect(trappedFocusIndex(2, 1, true)).toBe(0);
    expect(trappedFocusIndex(0, -1, false)).toBe(-1);
  });
});

describe('clearReconnectReminders', () => {
  function recorder(result: unknown) {
    const calls: Array<[string, ...unknown[]]> = [];
    const builder: Record<string, unknown> = {};
    for (const m of ['update', 'eq', 'is']) {
      builder[m] = (...args: unknown[]) => {
        calls.push([m, ...args]);
        return builder;
      };
    }
    builder.then = (
      ok: (v: unknown) => unknown,
      bad: (e: unknown) => unknown
    ) =>
      (result instanceof Error
        ? Promise.reject(result)
        : Promise.resolve(result)
      ).then(ok, bad);
    const sb = {
      from: (table: string) => {
        calls.push(['from', table]);
        return builder;
      },
    } as unknown as SupabaseClient;
    return { sb, calls };
  }

  it("marks the holder's unread reminders of the workspace read", async () => {
    const { sb, calls } = recorder({ error: null });
    const at = new Date('2026-12-04T07:00:00Z');
    await clearReconnectReminders(sb, 'u-1', ACC, at);
    expect(calls).toEqual([
      ['from', 'notifications'],
      ['update', { read_at: '2026-12-04T07:00:00.000Z' }],
      ['eq', 'user_id', 'u-1'],
      ['eq', 'account_id', ACC],
      ['eq', 'type', 'whatsapp_reconnect_reminder'],
      ['is', 'read_at', null],
    ]);
  });

  it('never throws', async () => {
    const { sb } = recorder(new Error('offline'));
    await expect(
      clearReconnectReminders(sb, 'u-1', ACC)
    ).resolves.toBeUndefined();
  });
});

describe('onMyWhatsAppTab', () => {
  it('is Settings with the profile tab only', () => {
    expect(onMyWhatsAppTab('/settings', 'profile')).toBe(true);
    expect(onMyWhatsAppTab('/settings', null)).toBe(false);
    expect(onMyWhatsAppTab('/inbox', 'profile')).toBe(false);
  });

  it('is where "Reconnect now" lands', () => {
    const url = new URL(RECONNECT_HREF, 'https://x.test');
    expect(onMyWhatsAppTab(url.pathname, url.searchParams.get('tab'))).toBe(
      true
    );
    expect(url.hash).toBe('#my-whatsapp');
  });
});

describe('remindersAnswered', () => {
  it('marks the shown one and every older unread one of its workspace', () => {
    const rows = [
      reminder('old', '2026-12-03T06:00:00Z'),
      reminder('shown', '2026-12-04T06:00:00Z'),
      reminder('newer', '2026-12-04T11:00:00Z'),
      reminder('ws2', '2026-12-03T06:00:00Z', { account_id: 'acc-2' }),
      reminder('read', '2026-12-02T06:00:00Z', { read_at: '2026-12-02T07Z' }),
    ];
    expect(remindersAnswered(rows, rows[1]).sort()).toEqual(['old', 'shown']);
  });
});

describe('applyReminderChange', () => {
  const held = [reminder('a', '2026-12-04T06:00:00Z')];

  it('adds a new unread reminder', () => {
    const row = reminder('b', '2026-12-04T11:00:00Z');
    expect(
      applyReminderChange(held, { type: 'insert', row }).map((n) => n.id)
    ).toEqual(['a', 'b']);
  });

  it('drops one read elsewhere or deleted', () => {
    const read = { ...held[0], read_at: '2026-12-04T07:00:00Z' };
    expect(applyReminderChange(held, { type: 'update', row: read })).toEqual(
      []
    );
    expect(
      applyReminderChange(held, { type: 'delete', row: { id: 'a' } })
    ).toEqual([]);
  });

  it('leaves other types alone', () => {
    const row = { ...reminder('x', '2026-12-04T11:00:00Z'), type: 'mention' };
    expect(
      applyReminderChange(held, { type: 'insert', row: row as Notification })
    ).toBe(held);
  });
});

describe('reminderNumberName', () => {
  it('reads the name from the bell title', () => {
    expect(reminderNumberName(reminder('a', 'x'))).toBe('Sales (…4567)');
  });

  it('never shows a whole phone number', () => {
    const name = reminderNumberName({
      title: 'Reconnect your WhatsApp +971 50 123 4567',
    });
    expect(name).toBe('…4567');
    expect(
      reminderNumberName({
        title: 'Reconnect your WhatsApp WhatsApp 971501234567',
      })
    ).toBe('WhatsApp …4567');
  });

  it('is empty for a title of another shape', () => {
    expect(reminderNumberName({ title: 'Something else' })).toBe('');
  });
});

describe('reconnectCallBusy', () => {
  const panel = (endedAt: string | null) => ({ endedAt });
  it('holds the card in a meeting call', () => {
    expect(reconnectCallBusy(true, null)).toBe(true);
  });
  it('holds it while the phone rings', () => {
    expect(reconnectCallBusy(false, { ringing: {}, panel: null })).toBe(true);
  });
  it('holds it while the call panel is open', () => {
    expect(
      reconnectCallBusy(false, { ringing: null, panel: panel(null) })
    ).toBe(true);
  });
  it('holds it through the wrap-up after hang-up, where the notes box has focus', () => {
    expect(
      reconnectCallBusy(false, {
        ringing: null,
        panel: panel('2026-12-04T10:20:00Z'),
      })
    ).toBe(true);
  });
  it('lets it show with no call', () => {
    expect(reconnectCallBusy(false, null)).toBe(false);
    expect(reconnectCallBusy(false, { ringing: null, panel: null })).toBe(
      false
    );
  });
});
