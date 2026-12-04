import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import {
  reconnectReminder,
  reminderSlot,
  runReconnectReminders,
} from './reconnect-reminders';

type Row = Record<string, unknown>;

/**
 * An in-memory stand-in for the service-role client: select with eq/in
 * filters, insert (the reminders table refuses a second config + slot with
 * 23505, as 391's primary key does) and delete.
 */
function fakeAdmin(tables: Record<string, Row[]>) {
  const pk: Record<string, string[]> = {
    whatsapp_reconnect_reminders: ['config_id', 'slot_key'],
  };
  function from(table: string) {
    const rows = (tables[table] ??= []);
    const filters: Array<(r: Row) => boolean> = [];
    let op: 'select' | 'delete' = 'select';
    const builder = {
      select: () => builder,
      eq: (col: string, v: unknown) => {
        filters.push((r) => r[col] === v);
        return builder;
      },
      in: (col: string, vs: unknown[]) => {
        filters.push((r) => vs.includes(r[col]));
        return builder;
      },
      delete: () => {
        op = 'delete';
        return builder;
      },
      insert: (row: Row) => {
        const key = pk[table];
        if (key && rows.some((r) => key.every((k) => r[k] === row[k]))) {
          return Promise.resolve({
            error: { code: '23505', message: 'duplicate key' },
          });
        }
        rows.push(row);
        return Promise.resolve({ error: null });
      },
      then: (resolve: (v: unknown) => unknown) => {
        const hit = rows.filter((r) => filters.every((f) => f(r)));
        if (op === 'delete') {
          tables[table] = rows.filter((r) => !hit.includes(r));
          return Promise.resolve({ error: null }).then(resolve);
        }
        return Promise.resolve({ data: hit, error: null }).then(resolve);
      },
    };
    return builder;
  }
  return { from } as unknown as SupabaseClient;
}

const ACCOUNT = 'acc-1';
const HOLDER = 'user-1';

function personal(over: Row = {}): Row {
  return {
    id: 'cfg-1',
    account_id: ACCOUNT,
    user_id: HOLDER,
    provider: 'openwa',
    is_personal: true,
    label: 'Sara',
    waba_id: '971501234567',
    phone_number_id: 'sess-1',
    status: 'disconnected',
    connected_at: '2026-11-01T08:00:00Z',
    // Down since 08:00 Dubai time.
    updated_at: '2026-12-04T04:00:00Z',
    ...over,
  };
}

function world(over: Row = {}, profile: Row = {}) {
  return {
    whatsapp_config: [personal(over)],
    profiles: [
      {
        account_id: ACCOUNT,
        user_id: HOLDER,
        deactivated_at: null,
        ...profile,
      },
    ],
    team_activity_settings: [] as Row[],
    notifications: [] as Row[],
    whatsapp_reconnect_reminders: [] as Row[],
  };
}

// 10:30 in Dubai (UTC+4).
const AT_1030 = new Date('2026-12-04T06:30:00Z');

describe('reminderSlot', () => {
  it('names the morning and afternoon slots in the workspace zone', () => {
    expect(reminderSlot(new Date('2026-12-04T06:00:00Z'), 'Asia/Dubai')).toBe(
      '2026-12-04T10'
    );
    expect(reminderSlot(new Date('2026-12-04T11:00:00Z'), 'Asia/Dubai')).toBe(
      '2026-12-04T15'
    );
  });

  it('has no slot before 10:00 local', () => {
    expect(
      reminderSlot(new Date('2026-12-04T05:59:00Z'), 'Asia/Dubai')
    ).toBeNull();
    // 02:00 local on the 5th: the 15:00 slot of the 4th is over.
    expect(
      reminderSlot(new Date('2026-12-04T22:00:00Z'), 'Asia/Dubai')
    ).toBeNull();
  });

  it('keeps a slot open until the next, so a late tick still sends', () => {
    // 14:59 Dubai: still the morning slot.
    expect(reminderSlot(new Date('2026-12-04T10:59:00Z'), 'Asia/Dubai')).toBe(
      '2026-12-04T10'
    );
    // 23:30 Dubai: still the afternoon slot.
    expect(reminderSlot(new Date('2026-12-04T19:30:00Z'), 'Asia/Dubai')).toBe(
      '2026-12-04T15'
    );
  });

  it('reads the hour and date in the given zone', () => {
    const at = new Date('2026-12-04T06:30:00Z');
    expect(reminderSlot(at, 'UTC')).toBeNull();
    expect(reminderSlot(at, 'Asia/Tokyo')).toBe('2026-12-04T15');
    // An unknown zone is read as Dubai.
    expect(reminderSlot(at, 'Not/AZone')).toBe('2026-12-04T10');
  });
});

describe('runReconnectReminders', () => {
  it('rings the holder of a number down 30 minutes or more', async () => {
    const t = world();
    const out = await runReconnectReminders(fakeAdmin(t), {
      now: () => AT_1030,
    });
    expect(out).toEqual({ due: 1, sent: 1, claimed: 0, failed: 0 });
    expect(t.notifications).toHaveLength(1);
    const bell = t.notifications[0];
    expect(bell).toMatchObject({
      account_id: ACCOUNT,
      user_id: HOLDER,
      type: 'whatsapp_reconnect_reminder',
      meta: { personal: true, config_id: 'cfg-1', slot: '2026-12-04T10' },
    });
    expect(bell.body).toContain('Settings → Profile → My WhatsApp');
    // The tail of the number only, never the whole of it.
    expect(JSON.stringify(bell)).not.toContain('971501234567');
    expect(t.whatsapp_reconnect_reminders).toHaveLength(1);
  });

  it('rings once per slot: a second tick in the same slot does nothing', async () => {
    const t = world();
    const admin = fakeAdmin(t);
    await runReconnectReminders(admin, { now: () => AT_1030 });
    const again = await runReconnectReminders(admin, {
      now: () => new Date('2026-12-04T09:00:00Z'),
    });
    expect(again).toEqual({ due: 1, sent: 0, claimed: 1, failed: 0 });
    expect(t.notifications).toHaveLength(1);
    // The afternoon slot rings again.
    await runReconnectReminders(admin, {
      now: () => new Date('2026-12-04T11:05:00Z'),
    });
    expect(t.notifications).toHaveLength(2);
  });

  it('waits until the number has been down 30 minutes', async () => {
    const t = world({ updated_at: '2026-12-04T06:10:00Z' });
    await runReconnectReminders(fakeAdmin(t), { now: () => AT_1030 });
    expect(t.notifications).toHaveLength(0);
  });

  it('stops once the number is connected again', async () => {
    const t = world({ status: 'connected' });
    await runReconnectReminders(fakeAdmin(t), { now: () => AT_1030 });
    expect(t.notifications).toHaveLength(0);
  });

  it('never reminds a deactivated holder', async () => {
    const t = world({}, { deactivated_at: '2026-12-01T00:00:00Z' });
    await runReconnectReminders(fakeAdmin(t), { now: () => AT_1030 });
    expect(t.notifications).toHaveLength(0);
  });

  it('never reminds about a company number', async () => {
    const t = world({ is_personal: false });
    await runReconnectReminders(fakeAdmin(t), { now: () => AT_1030 });
    expect(t.notifications).toHaveLength(0);
  });

  it('skips a number never linked (a QR still waiting)', async () => {
    const t = world({ connected_at: null });
    await runReconnectReminders(fakeAdmin(t), { now: () => AT_1030 });
    expect(t.notifications).toHaveLength(0);
  });

  it("uses the workspace's saved time zone", async () => {
    const t = world();
    t.team_activity_settings.push({ account_id: ACCOUNT, timezone: 'UTC' });
    // 06:30 UTC: before the UTC workspace's first slot.
    await runReconnectReminders(fakeAdmin(t), { now: () => AT_1030 });
    expect(t.notifications).toHaveLength(0);
  });

  it('gives the slot back when the bell is not saved', async () => {
    const t = world();
    const base = fakeAdmin(t);
    const admin = {
      from: (table: string) =>
        table === 'notifications'
          ? {
              insert: () =>
                Promise.resolve({ error: { message: 'check violation' } }),
            }
          : base.from(table),
    } as unknown as SupabaseClient;
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const out = await runReconnectReminders(admin, { now: () => AT_1030 });
    err.mockRestore();
    expect(out.failed).toBe(1);
    expect(t.whatsapp_reconnect_reminders).toHaveLength(0);
  });
});

describe('reconnectReminder', () => {
  it('names the number and the fix', () => {
    const w = reconnectReminder('Sara (…4567)');
    expect(w.title).toBe('Reconnect your WhatsApp Sara (…4567)');
    expect(w.body).toMatch(/^Your WhatsApp \(Sara \(…4567\)\) is disconnected/);
    expect(w.body).toContain('scan the QR code with your phone');
  });
});
