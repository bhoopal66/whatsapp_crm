import { describe, expect, it } from 'vitest';

import { toChatError } from '../errors';
import { sharedWaHistoryCardView } from '../share';
import { toSharedWaHistoryCard } from '../types';

const row = {
  message_id: 'm1',
  hidden: false,
  import_id: 'i1',
  contact_id: 'c1',
  contact_name: '  Sara Ahmed ',
  message_count: 412,
  media_count: 37,
  first_sent_at: '2024-01-03T08:00:00Z',
  last_sent_at: '2026-11-30T17:45:00Z',
  imported_at: '2026-12-01T09:00:00Z',
};

describe('toSharedWaHistoryCard', () => {
  it('reads every column', () => {
    expect(toSharedWaHistoryCard(row)).toEqual({
      messageId: 'm1',
      hidden: false,
      importId: 'i1',
      contactId: 'c1',
      contactName: '  Sara Ahmed ',
      messageCount: 412,
      mediaCount: 37,
      firstSentAt: '2024-01-03T08:00:00Z',
      lastSentAt: '2026-11-30T17:45:00Z',
      importedAt: '2026-12-01T09:00:00Z',
    });
  });

  it('reads a bigint sent as a string', () => {
    const c = toSharedWaHistoryCard({ ...row, message_count: '9' });
    expect(c.messageCount).toBe(9);
  });

  it('is hidden unless the row says false', () => {
    expect(toSharedWaHistoryCard({ ...row, hidden: null }).hidden).toBe(true);
    expect(toSharedWaHistoryCard({ message_id: 'm1' }).hidden).toBe(true);
  });
});

describe('sharedWaHistoryCardView', () => {
  it('shows the name, counts, date range and the customer page', () => {
    expect(sharedWaHistoryCardView(toSharedWaHistoryCard(row))).toEqual({
      access: true,
      contactId: 'c1',
      href: '/contacts/c1',
      name: 'Sara Ahmed',
      messageCount: 412,
      mediaCount: 37,
      from: '2024-01-03T08:00:00Z',
      to: '2026-11-30T17:45:00Z',
    });
  });

  it('gives a hidden card no name, count or date, whatever the row carried', () => {
    const view = sharedWaHistoryCardView(
      toSharedWaHistoryCard({ ...row, hidden: true })
    );
    expect(view).toEqual({ access: false });
    expect(JSON.stringify(view)).not.toContain('Sara');
  });

  it('is no access without a contact to link to', () => {
    expect(
      sharedWaHistoryCardView(
        toSharedWaHistoryCard({ ...row, contact_id: null })
      )
    ).toEqual({ access: false });
  });

  it('counts a history with nothing left as empty, with no name as null', () => {
    const view = sharedWaHistoryCardView(
      toSharedWaHistoryCard({
        ...row,
        contact_name: ' ',
        message_count: null,
        media_count: null,
        first_sent_at: null,
        last_sent_at: null,
      })
    );
    expect(view).toMatchObject({
      access: true,
      name: null,
      messageCount: 0,
      mediaCount: 0,
      from: null,
      to: null,
    });
  });
});

describe('401 refusal hints → ChatError keys', () => {
  it.each([
    ['22023', 'CLIENT_ID_REQUIRED', 'INVALID', 'clientIdRequired'],
    ['22023', 'CLIENT_ID_REUSED', 'INVALID', 'clientIdReused'],
    ['42501', 'NOT_ALLOWED', 'FORBIDDEN', 'historyNotShareable'],
    ['55000', 'IMPORT_NOT_DONE', 'INVALID', 'historyNotReady'],
    ['42501', 'DM_NOT_ALLOWED', 'FORBIDDEN', 'historyNoDm'],
    ['42501', 'GUEST_IN_CHANNEL', 'FORBIDDEN', 'historyGuestInChannel'],
  ])('%s %s', (code, hint, chatCode, key) => {
    const e = toChatError({ code, hint, message: 'chat_share_wa_history: …' });
    expect(e.code).toBe(chatCode);
    expect(e.key).toBe(key);
    expect(e.sqlState).toBe(code);
  });

  it('wins over the wording', () => {
    const e = toChatError({
      code: '42501',
      hint: 'GUEST_IN_CHANNEL',
      message:
        'chat_share_wa_history: a history cannot be shared into a channel with a bank guest',
    });
    expect(e.key).toBe('historyGuestInChannel');
  });

  it('is ignored under another SQLSTATE or when unknown', () => {
    expect(
      toChatError({ code: '22023', hint: 'NOT_ALLOWED', message: 'x' }).key
    ).toBe('invalid');
    expect(
      toChatError({ code: '42501', hint: 'constructor', message: 'x' }).key
    ).toBe('forbidden');
  });

  it('leaves the existing refusals as they were', () => {
    expect(toChatError({ code: 'CH001', message: 'off' }).key).toBe('disabled');
    expect(
      toChatError({ code: '42501', message: 'channel is archived' }).key
    ).toBe('archived');
  });
});
