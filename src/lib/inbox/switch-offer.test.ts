import { describe, expect, it } from 'vitest';

import type { AccountNumber } from '@/hooks/use-whatsapp-numbers';

import { numbersToSwitchTo } from './switch-offer';

function num(id: string, extra: Partial<AccountNumber> = {}): AccountNumber {
  return {
    id,
    provider: 'whapi',
    label: id,
    waba_id: null,
    phone_number_id: `pn-${id}`,
    is_primary: false,
    status: 'connected',
    is_personal: false,
    user_id: null,
    access_restricted: false,
    ...extra,
  };
}

const F1 = num('f1', { is_primary: true, status: 'disconnected' });
const F2 = num('f2');
const F3 = num('f3', { provider: 'openwa' });
const F4 = num('f4', { provider: 'openwa' });
const META = num('meta', { provider: 'meta' });
const ALL = [META, F1, F2, F3, F4];
const on = (user_id: string, ...ids: string[]) =>
  ids.map((config_id) => ({ config_id, user_id }));
const OTHERS = on('someone-else', 'f1', 'f2', 'f3');
const offer = (
  allocations: ReturnType<typeof on> | null,
  isAdmin = false,
  numbers = ALL,
  downId = 'f1'
) =>
  numbersToSwitchTo(numbers, downId, {
    userId: 'me',
    isAdmin,
    allocations,
  }).map((n) => n.id);

describe('numbersToSwitchTo', () => {
  it("offers the person's own phone numbers first, then shared ones", () => {
    expect(offer([...OTHERS, ...on('me', 'f1', 'f3')])).toEqual(['f3', 'f4']);
    expect(offer([...OTHERS, ...on('me', 'f3', 'f2')])).toEqual([
      'f2',
      'f3',
      'f4',
    ]);
  });

  it('never offers a number the person may not use', () => {
    expect(offer(OTHERS)).toEqual(['f4']);
    expect(offer(OTHERS, true)).toEqual(['f2', 'f3', 'f4']);
  });

  it('never offers a disconnected or a personal number, or the same one', () => {
    const mine = num('mine', {
      provider: 'openwa',
      is_personal: true,
      user_id: 'me',
    });
    expect(
      offer([], false, [F1, { ...F2, status: 'disconnected' }, mine])
    ).toEqual([]);
    // The send was just refused, whatever the stored status still says.
    expect(offer([], false, [{ ...F1, status: 'connected' }])).toEqual([]);
  });

  it('offers phone numbers for a Meta number too, never the other way', () => {
    expect(offer(OTHERS, true, ALL.slice(0, 3), 'meta')).toEqual(['f2']);
    expect(offer(OTHERS, true, [META, F1])).toEqual([]);
  });

  it('offers nothing until it is known who may use what', () => {
    expect(offer(null)).toEqual([]);
  });
});
