import { describe, expect, it } from 'vitest';

import type { Notification } from '@/types';

import {
  RECONNECT_HREF,
  applyReminderChange,
  onMyWhatsAppTab,
  reconnectPopup,
  reminderNumberName,
  remindersAnswered,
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
