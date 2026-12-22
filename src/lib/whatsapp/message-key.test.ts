import { describe, expect, it } from 'vitest';

import { idPatterns, messageKey } from './message-key';

const GROUP = '120363000000000001@g.us';

// Invented keys; the first two hold both characters Whapi replaces.
const KEYS: [string, string][] = [
  ['3EB0FBEFFF0011223344FF', 'PrD77_8AESIzRP8-gAbCdEf'],
  ['A5FFEEDDCCBBAA99887766554433FBFF', 'pf_u3cy7qpmId2ZVRDP7_w-wXy'],
  ['3AFBF0C1D2E3F4051627', 'OvvwwdLj9AUWJw-g1-2'],
];

describe('messageKey', () => {
  it.each(KEYS)('reads %s from both gateways', (key, whapi) => {
    expect(messageKey(`true_${GROUP}_${key}_99990000@lid`)).toBe(key);
    expect(messageKey(`false_${GROUP}_${key}_971500000001@c.us`)).toBe(key);
    expect(messageKey(`true_${GROUP}_${key}`)).toBe(key);
    expect(messageKey(whapi)).toBe(key);
  });

  it('is null for an id without a readable key', () => {
    for (const id of [
      '',
      'm-1',
      'wamid.HBgLOTcx',
      'a.b.c.d.e-x',
      `true_${GROUP}`,
    ])
      expect(messageKey(id)).toBeNull();
  });
});

describe('idPatterns', () => {
  it.each(KEYS)('finds the ids with %s, and only those', (key, whapi) => {
    const like = idPatterns(key).map(
      (p) =>
        new RegExp(
          `^${p.replace(/[.]/g, '\\.').replace(/%/g, '.*').replace(/_/g, '.')}$`
        )
    );
    const finds = (id: string) => like.map((p) => p.test(id));
    expect(finds(`false_${GROUP}_${key}`)).toEqual([true, false]);
    expect(finds(whapi)).toEqual([false, true]);
    expect(finds(`x${whapi}`)).toEqual([false, false]);
  });
});
