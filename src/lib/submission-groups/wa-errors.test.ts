import { describe, expect, it } from 'vitest';

import { unconfirmedCreate, unconfirmedError } from './service';
import { waitingForPaceText } from './pacing';
import {
  CREATE_STOPPED,
  closeRemaining,
  closeRemainingText,
  createRefused,
  createRefusedText,
  createWaits,
  NUMBER_DOWN_TEXT,
  paceWaitUntil,
} from './wa-errors';

describe('paceWaitUntil (457)', () => {
  const at = new Date('2026-12-18T10:31:00.000Z');
  it("reads back the time of pacing.ts's wait, alone or after an unconfirmed count", () => {
    expect(paceWaitUntil(waitingForPaceText(at))).toEqual(at);
    const u = { attempts: 4, at: new Date('2026-12-11T16:33:42.144Z') };
    expect(paceWaitUntil(unconfirmedError(u, waitingForPaceText(at)))).toEqual(
      at
    );
  });
  it('is null for any other reason', () => {
    expect(paceWaitUntil(null)).toBeNull();
    expect(
      paceWaitUntil('need channel authorization for create group')
    ).toBeNull();
    expect(paceWaitUntil(createRefusedText('opted_out'))).toBeNull();
    expect(
      paceWaitUntil(
        'Waiting for this number: it can make its next group at soon'
      )
    ).toBeNull();
  });
});

describe('createWaits', () => {
  const pace = waitingForPaceText(new Date('2026-12-23T12:18:00.000Z'));
  it('knows a wait for the pace and for the number, alone or after an unconfirmed count', () => {
    const u = { attempts: 2, at: new Date('2026-12-11T16:33:42.144Z') };
    // The last one is Whapi's, before the CRM knows that the phone is gone.
    const unlinked = 'need channel authorization for create group';
    for (const text of [pace, NUMBER_DOWN_TEXT, unlinked]) {
      expect(createWaits(text)).toBe(true);
      expect(createWaits(unconfirmedError(u, text))).toBe(true);
      // The cron's list leaves out texts that start with this word.
      expect(text.startsWith(CREATE_STOPPED)).toBe(false);
      expect(createRefused(text)).toBeNull();
    }
    expect(paceWaitUntil(NUMBER_DOWN_TEXT)).toBeNull();
  });
  it('a stopped create is left to a person, whatever its last attempt met', () => {
    const u = { attempts: 5, at: new Date('2026-12-11T16:33:42.144Z') };
    for (const text of [
      pace,
      NUMBER_DOWN_TEXT,
      'need channel authorization for create group',
    ])
      expect(createWaits(unconfirmedError(u, text))).toBe(false);
  });
  it('anything else is a failure, or nothing at all', () => {
    expect(createWaits(null)).toBe(false);
    expect(createWaits('a member could not be added')).toBe(false);
    expect(createWaits(createRefusedText('opted_out'))).toBe(false);
  });
});

describe('closeRemaining', () => {
  it('reads back how many are still in the group', () => {
    for (const n of [1, 2, 37])
      expect(closeRemaining(closeRemainingText(n))).toBe(n);
  });

  it('leaves any other close error alone', () => {
    expect(closeRemaining('not admin')).toBeNull();
    expect(closeRemaining(null)).toBeNull();
  });
});

describe('createRefused', () => {
  it('reads each reason back, alone and after an unconfirmed count', () => {
    const prior = { attempts: 2, at: new Date('2026-11-20T10:00:00.000Z') };
    for (const [reason, key] of [
      ['opted_out', 'optedOut'],
      ['do_not_contact', 'doNotContact'],
      [undefined, 'noNumber'],
    ] as const) {
      const text = createRefusedText(reason);
      expect(createRefused(text)).toBe(key);
      // The cron's list leaves out texts that start with this word.
      expect(text.startsWith(CREATE_STOPPED)).toBe(false);
      const counted = unconfirmedError(prior, text);
      expect(createRefused(counted)).toBe(key);
      expect(unconfirmedCreate(counted)).toEqual(prior);
    }
  });

  it('leaves any other create error alone', () => {
    expect(createRefused('not admin')).toBeNull();
    expect(createRefused(null)).toBeNull();
  });
});
