import { describe, expect, it } from 'vitest';

import type { AccountNumber } from '@/hooks/use-whatsapp-numbers';
import { parseNumberLoads } from '@/lib/whatsapp/spread';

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
    expect(preselectGroupNumber(options, ['mine', 'phone'], null)?.id).toBe(
      'other'
    );
  });

  it('stays on Whapi with every Whapi number down: OpenWA cannot create groups', () => {
    const options = [num('w', 'whapi', down), num('o', 'openwa')];
    expect(preselectGroupNumber(options, ['o'], null)?.id).toBe('w');
    const phones = [num('o1', 'openwa', down), num('o2', 'openwa')];
    expect(preselectGroupNumber(phones, [], null)?.id).toBe('o2');
  });

  it('keeps the order it had when all are connected, or none is', () => {
    for (const over of [{}, down]) {
      const options = [
        num('o', 'openwa', over),
        num('w1', 'whapi', over),
        num('w2', 'whapi', over),
      ];
      expect(preselectGroupNumber(options, ['o', 'w2'], null)?.id).toBe('w2');
      expect(preselectGroupNumber(options, [], null)?.id).toBe('w1');
    }
    expect(preselectGroupNumber([], [], null)).toBeNull();
  });

  it('while the phones share new work, the Whapi one with the fewest groups (466)', () => {
    const options = [
      num('w1', 'whapi', { is_primary: true }),
      num('w2', 'whapi'),
      num('w3', 'whapi', down),
      num('o', 'openwa'),
    ];
    const loads = parseNumberLoads({
      on: true,
      numbers: ['w1', 'w2', 'w3', 'o'].map((id, i) => ({
        id,
        groups: [4, 2, 0, 0][i],
      })),
    });
    expect(preselectGroupNumber(options, ['w1'], loads)?.id).toBe('w2');
    // A colleague's number is not among the options.
    expect(preselectGroupNumber([options[0]], [], loads)?.id).toBe('w1');
    // No Whapi one is connected: as without sharing.
    expect(preselectGroupNumber(options.slice(2), [], loads)?.id).toBe('w3');
  });
});
