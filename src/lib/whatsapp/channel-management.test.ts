import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { isLinkedDeviceProvider } from './channels';
import {
  MAX_CHANNEL_LABEL_LEN,
  MAX_CHANNEL_NOTE_LEN,
  channelDisplayName,
  channelNameWithPhone,
  isLinkedDeviceNumber,
  normalizeChannelLabel,
  normalizeChannelNote,
  providerLabel,
  usableNumbers,
  validateIdList,
  validateMemberIds,
} from './channel-management';

describe('normalizeChannelLabel', () => {
  it('trims and collapses whitespace', () => {
    expect(normalizeChannelLabel('  Sales   team ')).toEqual({
      ok: true,
      label: 'Sales team',
    });
  });
  it('rejects empty, non-string, and over-long names', () => {
    expect(normalizeChannelLabel('   ').ok).toBe(false);
    expect(normalizeChannelLabel(42).ok).toBe(false);
    expect(
      normalizeChannelLabel('x'.repeat(MAX_CHANNEL_LABEL_LEN + 1)).ok
    ).toBe(false);
    expect(normalizeChannelLabel('x'.repeat(MAX_CHANNEL_LABEL_LEN)).ok).toBe(
      true
    );
  });
});

describe('normalizeChannelNote (465)', () => {
  it('keeps one tidy line, and nothing where nothing is left', () => {
    expect(normalizeChannelNote('  Phone 3,\n blue   case ')).toEqual({
      ok: true,
      note: 'Phone 3, blue case',
    });
    for (const empty of ['', ' \n ', null]) {
      expect(normalizeChannelNote(empty)).toEqual({ ok: true, note: null });
    }
  });
  it('refuses what is no text, and what the database would refuse', () => {
    const longest = 'x'.repeat(MAX_CHANNEL_NOTE_LEN);
    expect(normalizeChannelNote(longest).ok).toBe(true);
    for (const bad of [undefined, 7, ['x'], `${longest}x`]) {
      expect(normalizeChannelNote(bad).ok).toBe(false);
    }
    const sql = readFileSync('supabase/migrations/465_number_note.sql', 'utf8');
    expect(sql).toContain(`char_length(note) <= ${MAX_CHANNEL_NOTE_LEN}`);
  });
});

describe('validateMemberIds', () => {
  const members = new Set(['u1', 'u2']);
  it('accepts account members and de-duplicates', () => {
    expect(validateMemberIds(['u1', 'u2', 'u1'], members)).toEqual({
      ok: true,
      ids: ['u1', 'u2'],
    });
  });
  it('accepts an empty list — the number becomes shared again', () => {
    expect(validateMemberIds([], members)).toEqual({ ok: true, ids: [] });
  });
  it('rejects someone from another account', () => {
    const r = validateMemberIds(['u1', 'intruder'], members);
    expect(r.ok).toBe(false);
  });
  it('rejects a malformed body', () => {
    expect(validateMemberIds('u1', members).ok).toBe(false);
    expect(validateMemberIds([1], members).ok).toBe(false);
  });
});

describe('channelDisplayName', () => {
  it('prefers the label, then the number, then the gateway id', () => {
    expect(
      channelDisplayName({
        label: 'Sales',
        waba_id: '+91',
        phone_number_id: 'CH',
      })
    ).toBe('Sales');
    expect(
      channelDisplayName({ label: null, waba_id: '+91', phone_number_id: 'CH' })
    ).toBe('+91');
    expect(
      channelDisplayName({ label: null, waba_id: null, phone_number_id: 'CH' })
    ).toBe('CH');
  });
});

describe('usableNumbers (mirrors can_use_channel, migration 061)', () => {
  const sales = { id: 'sales' };
  const support = { id: 'support' };
  const meta = { id: 'meta' };
  const all = [sales, support, meta];
  // sales → alice; support → bob; meta → nobody (shared)
  const allocations = [
    { config_id: 'sales', user_id: 'alice' },
    { config_id: 'support', user_id: 'bob' },
  ];

  it('gives an agent their own numbers plus the shared ones', () => {
    expect(usableNumbers(all, allocations, 'alice', false)).toEqual([
      sales,
      meta,
    ]);
  });
  it('gives an agent on no number only the shared ones', () => {
    expect(usableNumbers(all, allocations, 'carol', false)).toEqual([meta]);
  });
  it('gives an admin every number', () => {
    expect(usableNumbers(all, allocations, 'carol', true)).toEqual(all);
  });
  it('gives nobody anything before the user is known', () => {
    expect(usableNumbers(all, allocations, null, false)).toEqual([]);
  });

  describe('a personal number (190)', () => {
    const mine = { id: 'mine', is_personal: true, user_id: 'alice' };
    const list = [sales, mine];
    it('is not shared: only its owner and admins may use it', () => {
      // No allocation rows, yet carol must not get it as "shared".
      expect(usableNumbers(list, allocations, 'carol', false)).toEqual([]);
      expect(usableNumbers(list, allocations, 'alice', false)).toEqual([
        sales,
        mine,
      ]);
      expect(usableNumbers(list, allocations, 'carol', true)).toEqual(list);
    });
    it('is not offered to anyone before the user is known', () => {
      expect(usableNumbers([mine], [], null, false)).toEqual([]);
    });
  });
});

describe('channelNameWithPhone', () => {
  const whapi = {
    provider: 'whapi',
    label: 'whapi 1',
    waba_id: '971500005678',
    phone_number_id: 'NIGHTW-JJC9J',
  };

  it('adds the paired phone to a Whapi number', () => {
    expect(channelNameWithPhone(whapi)).toBe('whapi 1 · +971500005678');
  });

  it('does not repeat a name that already is the number', () => {
    expect(
      channelNameWithPhone({ ...whapi, label: 'WhatsApp 971500005678' })
    ).toBe('WhatsApp 971500005678');
    expect(channelNameWithPhone({ ...whapi, label: null })).toBe(
      '971500005678'
    );
  });

  it('shows just the name when no phone is known', () => {
    expect(channelNameWithPhone({ ...whapi, waba_id: null })).toBe('whapi 1');
  });

  it('adds the paired phone to an OpenWA number (waba_id is its phone, 144)', () => {
    expect(channelNameWithPhone({ ...whapi, provider: 'openwa' })).toBe(
      'whapi 1 · +971500005678'
    );
  });

  it('never shows a Meta WABA id as a phone', () => {
    expect(
      channelNameWithPhone({
        provider: 'meta',
        label: 'Marketing 1',
        waba_id: '491532200719769',
        phone_number_id: '713442518525749',
      })
    ).toBe('Marketing 1');
  });
});

describe('validateIdList', () => {
  it('accepts a list of strings and drops repeats', () => {
    expect(validateIdList(['t1', 't2', 't1'], 'team_ids')).toEqual({
      ok: true,
      ids: ['t1', 't2'],
    });
    expect(validateIdList([], 'team_ids')).toEqual({ ok: true, ids: [] });
  });
  it('rejects anything that is not a list of strings, naming the field', () => {
    expect(validateIdList('t1', 'team_ids')).toEqual({
      ok: false,
      error: 'team_ids must be an array of ids',
    });
    expect(validateIdList(['t1', 2], 'channel_ids').ok).toBe(false);
    expect(validateIdList(null, 'channel_ids').ok).toBe(false);
  });
});

describe('browser-safe provider mirrors', () => {
  it('isLinkedDeviceNumber agrees with isLinkedDeviceProvider', () => {
    for (const p of ['whapi', 'meta', 'openwa'] as const)
      expect(isLinkedDeviceNumber(p)).toBe(isLinkedDeviceProvider(p));
    expect(isLinkedDeviceNumber('something-else')).toBe(false);
  });

  it('providerLabel names each provider as describeChannel does', () => {
    expect(providerLabel('whapi')).toBe('Whapi');
    expect(providerLabel('meta')).toBe('Cloud API');
    expect(providerLabel('openwa')).toBe('OpenWA');
  });
});

describe('usableNumbers: a limited number nobody is left on (314)', () => {
  it('is for admins, not for everyone', () => {
    const numbers = [
      { id: 'open' },
      { id: 'limited', access_restricted: true },
    ];
    const ids = (admin: boolean) =>
      usableNumbers(numbers, [], 'u1', admin).map((n) => n.id);
    expect(ids(false)).toEqual(['open']);
    expect(ids(true)).toEqual(['open', 'limited']);
  });
});
