import { describe, expect, it } from 'vitest';

import type { AccountNumber } from '@/hooks/use-whatsapp-numbers';

import { preselectGroupNumber } from './preselect-number';

const num = (
  id: string,
  provider: AccountNumber['provider'],
  over: Partial<AccountNumber> = {}
): AccountNumber => ({
  id,
  provider,
  label: id,
  waba_id: null,
  phone_number_id: `pn-${id}`,
  is_primary: false,
  status: 'connected',
  is_personal: false,
  user_id: null,
  access_restricted: false,
  ...over,
});
const down = { status: 'disconnected' };

describe('preselectGroupNumber', () => {
  it('passes over a down number, even the own and default one, for a connected Whapi one', () => {
    const options = [
      num('mine', 'whapi', { ...down, is_primary: true }),
      num('phone', 'openwa'),
      num('other', 'whapi'),
    ];
    expect(preselectGroupNumber(options, ['mine', 'phone'])?.id).toBe('other');
  });

  it('stays on Whapi with every Whapi number down: OpenWA cannot create groups', () => {
    const options = [num('w', 'whapi', down), num('o', 'openwa')];
    expect(preselectGroupNumber(options, ['o'])?.id).toBe('w');
    const phones = [num('o1', 'openwa', down), num('o2', 'openwa')];
    expect(preselectGroupNumber(phones, [])?.id).toBe('o2');
  });

  it('keeps the order it had when all are connected, or none is', () => {
    for (const over of [{}, down]) {
      const options = [
        num('o', 'openwa', over),
        num('w1', 'whapi', over),
        num('w2', 'whapi', over),
      ];
      expect(preselectGroupNumber(options, ['o', 'w2'])?.id).toBe('w2');
      expect(preselectGroupNumber(options, [])?.id).toBe('w1');
    }
    expect(preselectGroupNumber([], [])).toBeNull();
  });
});
