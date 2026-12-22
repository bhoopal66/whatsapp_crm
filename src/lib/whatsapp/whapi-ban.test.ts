import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nextHealth } from './channel-health';
import { forgetBan, isBanned, noteWhapiState, saysBanned } from './whapi-ban';

const BANNED = { status: 'ERROR', reason: 'banned' };

beforeEach(() => forgetBan('a'));

describe('saysBanned', () => {
  it('is Whapi naming the ban as the reason of its ERROR state', () => {
    expect(saysBanned(BANNED)).toBe(true);
    expect(saysBanned({ status: 'ERROR', reason: 'Account banned' })).toBe(
      true
    );
  });

  it('is no other fault', () => {
    for (const reason of ['bad proxy', 'proxy blocked', '', null, undefined]) {
      expect(saysBanned({ status: 'ERROR', reason })).toBe(false);
    }
    expect(saysBanned({ status: 'LAUNCH', reason: 'banned' })).toBe(false);
  });
});

describe('isBanned', () => {
  it('stands until the next clear word, which nextHealth calls clear too', () => {
    for (const status of [
      'AUTH',
      'QR',
      'ERROR',
      'LAUNCH',
      'INIT',
      'NOT_INIT',
      'STOP',
      'SYNC_ERROR',
    ]) {
      noteWhapiState('a', BANNED);
      noteWhapiState('a', { status });
      const { reason } = nextHealth('', { ok: true, status });
      expect([status, isBanned('a')]).toEqual([
        status,
        reason === 'inconclusive',
      ]);
    }
  });

  it('is about one number, and over when its token is replaced', () => {
    noteWhapiState('a', BANNED);
    expect(isBanned('a')).toBe(true);
    expect(isBanned('b')).toBe(false);
    forgetBan('a');
    expect(isBanned('a')).toBe(false);
  });

  it('reaches another copy of this module: each route may have its own', async () => {
    noteWhapiState('a', BANNED);
    vi.resetModules();
    const copy = await import('./whapi-ban');
    expect(copy.noteWhapiState).not.toBe(noteWhapiState);
    expect(copy.isBanned('a')).toBe(true);
  });
});
