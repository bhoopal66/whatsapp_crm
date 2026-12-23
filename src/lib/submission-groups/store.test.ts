import type { SupabaseClient } from '@supabase/supabase-js';
import { describe, expect, it, vi } from 'vitest';

import {
  GROUP_COLUMNS,
  SubmissionGroupDbError,
  SubmissionGroupStore,
  toGroup,
} from './store';
import type { SubmissionGroup } from './store';
import { GROUP_PACE, SLOW_GROUP_PACE } from './pacing';
import { fakeSupabase } from './test-db';

const failing = (code: string | undefined) =>
  new SubmissionGroupStore({
    rpc: async () => ({ data: null, error: { message: 'boom', code } }),
  } as unknown as SupabaseClient);

describe('SubmissionGroupStore RPC errors', () => {
  it('carry the SQLSTATE so routes can tell an ended group apart', async () => {
    const err = await failing('55000')
      .accessSet('g', 'u', 'agent', null)
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SubmissionGroupDbError);
    expect((err as SubmissionGroupDbError).code).toBe('55000');
    expect((err as Error).message).toBe('sg_access_set: boom');
  });

  it('carry null when the driver gives no code', async () => {
    const err = await failing(undefined)
      .accessRemove('g', 'u')
      .catch((e: unknown) => e);
    expect((err as SubmissionGroupDbError).code).toBeNull();
  });
});

describe('a saved staff number (219, 299)', () => {
  it('is asked of its own function for an addition and for a removal', async () => {
    const calls: [string, unknown][] = [];
    const store = new SubmissionGroupStore({
      rpc: async (fn: string, args: unknown) => {
        calls.push([fn, args]);
        return { data: fn === 'staff_removal_phone' ? '971' : '', error: null };
      },
    } as unknown as SupabaseClient);
    expect(await store.staffSavedPhone('a1', 'u1')).toBeNull();
    expect(await store.staffRemovalPhone('a1', 'u1')).toBe('971');
    const args = { p_account: 'a1', p_user: 'u1' };
    expect(calls).toEqual([
      ['staff_saved_phone', args],
      ['staff_removal_phone', args],
    ]);
  });
});

describe('hasCopyOf', () => {
  const WA = '120363000000000001@g.us';
  const row = (group: string, key: string) => ({
    id: 1,
    group_id: group,
    wa_message_id: `true_${WA}_${key}_99990000@lid`,
  });
  const has = (rows: Record<string, unknown>[], id: string, only?: 'out') =>
    new SubmissionGroupStore(
      fakeSupabase({
        tables: { submission_group_messages: rows },
      }) as unknown as SupabaseClient
    ).hasCopyOf('g1', id, only);

  it("finds an own number's send by Whapi's id for the same message", async () => {
    const id = 'PrD77_8AESIzRP8-gAbCdEf';
    expect(await has([row('g1', '3EB0FBEFFF0011223344FF')], id)).toBe(true);
    expect(await has([row('g2', '3EB0FBEFFF0011223344FF')], id)).toBe(false);
    expect(await has([row('g1', '3EB0FBEFFF0011223344FE')], id)).toBe(false);
  });

  it("finds a phone's report of what the hosting number brought, and the other way round", async () => {
    const whapi = 'PrD77_8AESIzRP8-gAbCdEf';
    const phones = `false_${WA}_3EB0FBEFFF0011223344FF`;
    const stored = (wa_message_id: string) => [
      { id: 1, group_id: 'g1', wa_message_id },
    ];
    expect(await has(stored(whapi), phones)).toBe(true);
    expect(await has(stored(phones), whapi)).toBe(true);
    expect(await has(stored('PrD77_8AESIzRP9-gAbCdEf'), phones)).toBe(false);
  });

  it('can look at the sends alone', async () => {
    const id = 'PrD77_8AESIzRP8-gAbCdEf';
    const at = (direction: string) => [
      { ...row('g1', '3EB0FBEFFF0011223344FF'), direction },
    ];
    expect(await has(at('out'), id, 'out')).toBe(true);
    // The hosting number's copy was stored as somebody's message.
    expect(await has(at('in'), id, 'out')).toBe(false);
    expect(await has(at('in'), id)).toBe(true);
  });

  it('knows nothing of an id it cannot read', async () => {
    expect(
      await has([{ ...row('g1', 'x'), wa_message_id: 'm-1' }], 'm-1')
    ).toBe(false);
  });
});

describe('findByWaGroup', () => {
  it("finds the account's group by its WhatsApp id, whichever number hosts it", async () => {
    const WA = '120363000000000001@g.us';
    const row = (id: string, account_id: string, wa_group_id: string) => ({
      id,
      account_id,
      wa_group_id,
      channel_id: `host-of-${id}`,
      submission_ref: id,
      status: 'ACTIVE',
      created_at: '2026-10-16T10:00:00Z',
    });
    const store = new SubmissionGroupStore(
      fakeSupabase({
        tables: {
          submission_groups: [
            row('theirs', 'b', WA),
            row('another', 'a', '120363000000000002@g.us'),
            row('ours', 'a', WA),
          ],
        },
      }) as unknown as SupabaseClient
    );
    expect((await store.findByWaGroup('a', WA))?.id).toBe('ours');
    expect(await store.findByWaGroup('c', WA)).toBeNull();
  });
});

describe('unsettledSends', () => {
  it('lists the pending sends, oldest first', async () => {
    const row = (id: number, over: Record<string, unknown> = {}) => ({
      id,
      group_id: 'g1',
      direction: 'out',
      sender_user_id: 'kay',
      type: 'text',
      prefixed_body: 'hi',
      send_status: 'pending',
      wa_message_id: null,
      created_at: '2026-10-16T10:01:00.000Z',
      ...over,
    });
    const store = new SubmissionGroupStore(
      fakeSupabase({
        tables: {
          submission_group_messages: [
            row(1),
            row(2, { type: 'image', created_at: '2026-10-16T10:00:00.000Z' }),
            row(3, { send_status: 'sent', wa_message_id: 'w3' }),
            row(4, { send_status: 'blocked' }),
            row(5, { send_status: 'failed' }),
            row(6, { group_id: 'g2' }),
            row(7, { direction: 'in', send_status: null }),
          ],
        },
      }) as unknown as SupabaseClient
    );
    const send = { senderUserId: 'kay', text: 'hi' };
    expect(await store.unsettledSends('g1')).toEqual([
      {
        ...send,
        id: '2',
        type: 'image',
        createdAt: new Date('2026-10-16T10:00:00.000Z'),
      },
      {
        ...send,
        id: '1',
        type: 'text',
        createdAt: new Date('2026-10-16T10:01:00.000Z'),
      },
    ]);
  });
});

describe('the 1:1 invite (118)', () => {
  it('noteInvite calls sg_note_invite and answers its boolean', async () => {
    const calls: [string, unknown][] = [];
    const store = new SubmissionGroupStore({
      rpc: async (fn: string, args: unknown) => {
        calls.push([fn, args]);
        return { data: false, error: null };
      },
    } as unknown as SupabaseClient);
    expect(await store.noteInvite('g1', false, 'gateway down')).toBe(false);
    expect(calls).toEqual([
      [
        'sg_note_invite',
        { p_group: 'g1', p_sent: false, p_error: 'gateway down' },
      ],
    ]);
  });

  it('toGroup reads invite_sent_at and invite_send_error', () => {
    const g = toGroup({
      id: 'g1',
      account_id: 'a',
      submission_ref: 'S',
      status: 'ACTIVE',
      created_at: '2026-10-16T10:00:00Z',
      last_activity_at: '2026-10-16T10:00:00Z',
      invite_sent_at: '2026-10-16T10:05:00Z',
      invite_send_error: null,
    });
    expect(g.inviteSentAt).toEqual(new Date('2026-10-16T10:05:00Z'));
    expect(g.inviteSendError).toBeNull();
  });
});

describe('approved_at (422)', () => {
  const r = {
    id: 'g1',
    account_id: 'a',
    submission_ref: 'S',
    status: 'ACTIVE',
    created_at: '2026-12-12T10:00:00Z',
    last_activity_at: '2026-12-12T10:00:00Z',
  };

  it('is selected and read by toGroup; absent or NULL is null', () => {
    expect(GROUP_COLUMNS.split(', ')).toContain('approved_at');
    expect(
      toGroup({ ...r, approved_at: '2026-12-12T09:00:00Z' }).approvedAt
    ).toEqual(new Date('2026-12-12T09:00:00Z'));
    expect(toGroup({ ...r, approved_at: null }).approvedAt).toBeNull();
    expect(toGroup(r).approvedAt).toBeNull();
  });
});

describe('reconcileEcho (267)', () => {
  it('asks sg_reconcile_echo and answers its boolean', async () => {
    const rpc = vi.fn(async () => ({ data: true, error: null }));
    const store = new SubmissionGroupStore({
      rpc,
    } as unknown as SupabaseClient);
    const echo = {
      groupId: 'sg-1',
      waMessageId: 'wa-echo',
      type: 'image',
      text: 'Ali (Agent)',
    };
    expect(
      await store.reconcileEcho({
        ...echo,
        sentAt: new Date('2026-10-16T10:19:58.000Z'),
      })
    ).toBe(true);
    expect(rpc).toHaveBeenCalledExactlyOnceWith('sg_reconcile_echo', {
      p_group: 'sg-1',
      p_wa_message_id: 'wa-echo',
      p_type: 'image',
      p_text: 'Ali (Agent)',
      p_sent_at: '2026-10-16T10:19:58.000Z',
    });
    rpc.mockResolvedValue({ data: false, error: null });
    expect(await store.reconcileEcho({ ...echo, sentAt: null })).toBe(false);
    expect(rpc).toHaveBeenLastCalledWith(
      'sg_reconcile_echo',
      expect.objectContaining({ p_sent_at: null })
    );
  });
});

describe('wa_mode (136)', () => {
  it('open passes p_wa_mode, defaulting to group, and a NULL channel for none', async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const store = new SubmissionGroupStore({
      rpc: async (fn: string, args: Record<string, unknown>) => {
        calls.push([fn, args]);
        return { data: [{ group_id: 'g1', created: true }], error: null };
      },
    } as unknown as SupabaseClient);
    const base = {
      accountId: 'a',
      submissionRef: 'S',
      contactId: 'c',
      subject: 's',
      coordinatorPhone: null,
      access: [],
      keyId: null,
      customerName: null,
    };
    await store.open({ ...base, channelId: 'ch' });
    await store.open({ ...base, channelId: null, waMode: 'none' });
    expect(calls.map(([, a]) => [a.p_wa_mode, a.p_channel])).toEqual([
      ['group', 'ch'],
      ['none', null],
    ]);
  });

  it('open passes the customer name to sg_open as p_customer_name (141)', async () => {
    const calls: Record<string, unknown>[] = [];
    const store = new SubmissionGroupStore({
      rpc: async (_fn: string, args: Record<string, unknown>) => {
        calls.push(args);
        return { data: [{ group_id: 'g1', created: true }], error: null };
      },
    } as unknown as SupabaseClient);
    const base = {
      accountId: 'a',
      submissionRef: 'S',
      contactId: 'c',
      channelId: null,
      waMode: 'none' as const,
      subject: 's',
      coordinatorPhone: null,
      access: [],
      keyId: null,
    };
    await store.open({ ...base, customerName: 'CANTUS - F.Z.E' });
    await store.open({ ...base, customerName: null });
    expect(calls.map((a) => a.p_customer_name)).toEqual([
      'CANTUS - F.Z.E',
      null,
    ]);
  });

  it('open passes p_coordinator_phones and toGroup maps coordinator_phones (142)', async () => {
    const calls: Record<string, unknown>[] = [];
    const store = new SubmissionGroupStore({
      rpc: async (_fn: string, args: Record<string, unknown>) => {
        calls.push(args);
        return { data: [{ group_id: 'g1', created: true }], error: null };
      },
    } as unknown as SupabaseClient);
    const base = {
      accountId: 'a',
      submissionRef: 'S',
      contactId: 'c',
      channelId: 'ch',
      subject: 's',
      coordinatorPhone: null,
      access: [],
      keyId: null,
      customerName: null,
    };
    await store.open({ ...base, coordinatorPhones: ['971500000002'] });
    await store.open(base);
    expect(calls.map((a) => a.p_coordinator_phones)).toEqual([
      ['971500000002'],
      [],
    ]);
    const r = {
      id: 'g1',
      account_id: 'a',
      submission_ref: 'S',
      status: 'ACTIVE',
      created_at: '2026-10-16T10:00:00Z',
      last_activity_at: '2026-10-16T10:00:00Z',
    };
    expect(
      toGroup({ ...r, coordinator_phones: ['971500000002', '971500000003'] })
        .coordinatorPhones
    ).toEqual(['971500000002', '971500000003']);
    expect(toGroup(r).coordinatorPhones).toEqual([]);
  });

  it('toGroup reads wa_mode; a row without the column is a group row', () => {
    const r = {
      id: 'g1',
      account_id: 'a',
      submission_ref: 'S',
      status: 'ACTIVE',
      created_at: '2026-10-16T10:00:00Z',
      last_activity_at: '2026-10-16T10:00:00Z',
    };
    expect(toGroup({ ...r, wa_mode: 'none' }).waMode).toBe('none');
    expect(toGroup({ ...r, wa_mode: 'group' }).waMode).toBe('group');
    expect(toGroup(r).waMode).toBe('group');
  });

  /** A query builder that records every filter; awaiting it answers no rows. */
  const recording = () => {
    const filters: [string, ...unknown[]][] = [];
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'is', 'not', 'or', 'lt', 'order'])
      q[m] = (...args: unknown[]) => {
        filters.push([m, ...args]);
        return q;
      };
    q.limit = async () => ({ data: [], error: null });
    const store = new SubmissionGroupStore({
      from: () => q,
    } as unknown as SupabaseClient);
    return { store, filters };
  };

  it('listPendingCreates only lists group rows', async () => {
    const { store, filters } = recording();
    await store.listPendingCreates(new Date());
    expect(filters).toContainEqual(['eq', 'wa_mode', 'group']);
    // A stopped create must not fill the retry list for ever.
    expect(filters.find((f) => f[0] === 'or')?.[1]).toBe(
      'wa_create_error.is.null,wa_create_error.not.like.Stopped*'
    );
  });

  it('listUnclosedEnded only lists group rows', async () => {
    const { store, filters } = recording();
    await store.listUnclosedEnded();
    expect(filters).toContainEqual(['eq', 'wa_mode', 'group']);
  });

  it('listUnclosedEnded leaves out a number that is not connected', async () => {
    const { store, filters } = recording();
    await store.listUnclosedEnded();
    expect(filters).toContainEqual([
      'eq',
      'whatsapp_config.status',
      'connected',
    ]);
  });
});

describe('listWithoutCase (the cron opens the missing case)', () => {
  it('asks for ACTIVE API-created groups with an agent and no case, newest first', async () => {
    const filters: unknown[][] = [];
    const q: Record<string, unknown> = {};
    for (const m of ['select', 'eq', 'is', 'not', 'lt', 'order'])
      q[m] = (...args: unknown[]) => {
        filters.push([m, ...args]);
        return q;
      };
    q.limit = async (n: number) => {
      filters.push(['limit', n]);
      return { data: [{ id: 'g1', account_id: 'A', cases: [] }], error: null };
    };
    const store = new SubmissionGroupStore({
      from: () => q,
    } as unknown as SupabaseClient);
    expect(
      await store.listWithoutCase(new Date('2026-11-23T10:00:00Z'), {
        limit: 20,
      })
    ).toEqual([{ id: 'g1', accountId: 'A' }]);
    // The embeds and filters PostgREST was asked with when this was written.
    expect(filters).toEqual([
      [
        'select',
        'id, account_id, cases!cases_group_fkey(id), submission_group_access!inner(id)',
      ],
      ['eq', 'status', 'ACTIVE'],
      ['not', 'created_by_key', 'is', null],
      ['is', 'cases', null],
      ['eq', 'submission_group_access.label', 'agent'],
      ['is', 'submission_group_access.removed_at', null],
      ['lt', 'created_at', '2026-11-23T10:00:00.000Z'],
      ['order', 'created_at', { ascending: false }],
      ['limit', 20],
    ]);
  });
});

describe('openAccessLabel (163 bank, 173 team lead fallback)', () => {
  const store = (role: string | null, rows: Record<string, unknown>[]) => {
    const calls: string[] = [];
    const db = fakeSupabase({
      tables: { submission_group_access: rows },
      rpc: {
        sg_resolve_role: () => {
          calls.push('sg_resolve_role');
          return role;
        },
      },
    });
    return { s: new SubmissionGroupStore(db as never), calls };
  };
  const open = {
    group_id: 'g1',
    user_id: 'u1',
    label: 'agent',
    removed_at: null,
  };

  it('keeps the open row label and asks nothing more', async () => {
    const { s, calls } = store('coordinator', [open]);
    expect(await s.openAccessLabel('g1', 'u1')).toBe('agent');
    expect(calls).toEqual([]);
  });

  it('falls back to coordinator when sg_resolve_role says so', async () => {
    const { s } = store('coordinator', []);
    expect(await s.openAccessLabel('g1', 'u1')).toBe('coordinator');
  });

  it('falls back to team_lead when sg_resolve_role says so', async () => {
    const { s } = store('team_lead', []);
    expect(await s.openAccessLabel('g1', 'u1')).toBe('team_lead');
  });

  it('stays null for any other answer', async () => {
    expect(await store('agent', []).s.openAccessLabel('g1', 'u1')).toBeNull();
    expect(await store('admin', []).s.openAccessLabel('g1', 'u1')).toBeNull();
    expect(await store('owner', []).s.openAccessLabel('g1', 'u1')).toBeNull();
    expect(await store(null, []).s.openAccessLabel('g1', 'u1')).toBeNull();
  });
  it('sendLabel: an unlisted owner/admin sends as their role (352)', async () => {
    expect(await store('admin', []).s.sendLabel('g1', 'u1')).toBe('admin');
    expect(await store('owner', []).s.sendLabel('g1', 'u1')).toBe('owner');
    expect(await store('agent', []).s.sendLabel('g1', 'u1')).toBeNull();
    expect(await store(null, []).s.sendLabel('g1', 'u1')).toBeNull();
  });
  it('sendLabel: a listed owner/admin keeps the row label (352)', async () => {
    const { s, calls } = store('admin', [{ ...open, label: 'coordinator' }]);
    expect(await s.sendLabel('g1', 'u1')).toBe('coordinator');
    expect(calls).toEqual([]);
  });
});

describe('adoptionRivals', () => {
  const AT = new Date('2026-11-01T10:00:00Z');
  const row = (o: Record<string, unknown>) => ({
    account_id: 'a',
    channel_id: 'c',
    subject: 'Acme',
    wa_mode: 'group',
    wa_group_id: null,
    ended_at: null,
    ...o,
  });
  const rivals = (rows: Record<string, unknown>[]) =>
    new SubmissionGroupStore(
      fakeSupabase({
        tables: { submission_groups: rows },
      }) as unknown as SupabaseClient
    ).adoptionRivals(
      {
        id: 'me',
        accountId: 'a',
        channelId: 'c',
        subject: 'Acme',
        createdAt: AT,
      } as SubmissionGroup,
      ['x@g.us', 'y@g.us']
    );

  it('names the groups others hold and a twin without its group, never itself', async () => {
    expect(await rivals([row({ id: 'me' })])).toEqual({
      held: [],
      twin: false,
    });
    expect(
      await rivals([
        row({ id: 'me' }),
        row({ id: 'o', subject: 'Other', wa_group_id: 'x@g.us' }),
        row({ id: 't' }),
      ])
    ).toEqual({ held: ['x@g.us'], twin: true });
  });

  it('a twin ended before this submission existed is none; one ended since still is', async () => {
    const ended = (at: string) =>
      rivals([row({ id: 't', ended_at: at })]).then((r) => r.twin);
    expect(await ended('2026-11-01T09:00:00Z')).toBe(false);
    expect(await ended('2026-11-01T11:00:00Z')).toBe(true);
  });
});

describe('the pace of group creation (457)', () => {
  const paced = (answer: () => { data: unknown; error: unknown }) => {
    const calls: [string, Record<string, unknown>][] = [];
    const store = new SubmissionGroupStore({
      rpc: async (fn: string, args: Record<string, unknown>) => {
        calls.push([fn, args]);
        return answer();
      },
    } as unknown as SupabaseClient);
    return { store, calls };
  };

  it('reads since when a number is linked, and whether it is down', async () => {
    const row = {
      id: 'ch-1',
      account_id: 'acc-1',
      automation_only: false,
      status: 'connected',
      status_changed_at: '2026-12-22T12:18:00+00:00',
      connected_at: '2026-11-01T08:00:00+00:00',
    };
    const link = (over: Record<string, unknown> = {}) =>
      new SubmissionGroupStore(
        fakeSupabase({
          tables: { whatsapp_config: [{ ...row, ...over }] },
        }) as never
      ).numberLink('acc-1', 'ch-1');
    expect(await link()).toEqual({
      down: false,
      since: new Date('2026-12-22T12:18:00.000Z'),
    });
    // Not saved since migration 464: the time it was set up.
    expect(await link({ status_changed_at: null })).toEqual({
      down: false,
      since: new Date('2026-11-01T08:00:00.000Z'),
    });
    expect(await link({ status_changed_at: null, connected_at: null })).toEqual(
      { down: false, since: null }
    );
    expect(await link({ status: 'disconnected' })).toMatchObject({
      down: true,
    });
    // Removed meanwhile, another workspace's, or the one for automatic messages.
    for (const over of [
      { id: 'other' },
      { account_id: 'acc-2' },
      { automation_only: true },
    ])
      expect(await link(over)).toEqual({ down: true, since: null });
  });

  it('asks wa_group_spaced_slot with the pace and maps both answers', async () => {
    const { store, calls } = paced(() => ({
      data: { ok: true, slot: 'slot-1' },
      error: null,
    }));
    expect(await store.takeCreateSlot('acc-1', 'ch-1', GROUP_PACE)).toEqual({
      ok: true,
      slot: 'slot-1',
    });
    expect(calls).toEqual([
      [
        'wa_group_spaced_slot',
        {
          p_account: 'acc-1',
          p_channel: 'ch-1',
          p_min_gap_seconds: 600,
          p_per_hour: 4,
          p_per_day: 20,
          p_between_seconds: 900,
        },
      ],
    ]);
    const full = paced(() => ({
      data: { ok: false, next_at: '2026-12-18T10:00:00+00:00' },
      error: null,
    }));
    expect(
      await full.store.takeCreateSlot('acc-1', 'ch-1', SLOW_GROUP_PACE)
    ).toEqual({
      ok: false,
      nextAt: new Date('2026-12-18T10:00:00.000Z'),
    });
    expect(full.calls[0][1]).toMatchObject({
      p_min_gap_seconds: 3600,
      p_per_hour: 1,
      p_per_day: 5,
      p_between_seconds: 1800,
    });
  });

  it('throws on a database error or an answer it cannot read', async () => {
    await expect(
      failing('42501').takeCreateSlot('a', 'c', GROUP_PACE)
    ).rejects.toThrow('wa_group_spaced_slot: boom');
    await expect(
      paced(() => ({ data: null, error: null })).store.takeCreateSlot(
        'a',
        'c',
        GROUP_PACE
      )
    ).rejects.toBeInstanceOf(SubmissionGroupDbError);
    await expect(
      paced(() => ({ data: { ok: false }, error: null })).store.takeCreateSlot(
        'a',
        'c',
        GROUP_PACE
      )
    ).rejects.toBeInstanceOf(SubmissionGroupDbError);
  });

  it('voids a slot through wa_group_create_slot_void', async () => {
    const { store, calls } = paced(() => ({ data: true, error: null }));
    await store.voidCreateSlot('slot-1');
    expect(calls).toEqual([
      ['wa_group_create_slot_void', { p_slot: 'slot-1' }],
    ]);
    await expect(failing(undefined).voidCreateSlot('slot-1')).rejects.toThrow(
      'wa_group_create_slot_void: boom'
    );
  });
});
