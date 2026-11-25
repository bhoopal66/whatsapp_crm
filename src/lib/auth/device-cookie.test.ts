import { describe, expect, it } from 'vitest';

import { knownDevice, rememberDevice } from './device-cookie';

const T = Date.parse('2026-11-25T10:00:00Z');
const DAY = 24 * 3600_000;

describe('the device cookie', () => {
  it('knows the person who signed in here, whatever the case of the email', () => {
    const c = rememberDevice(undefined, 'Alice@Example.com', T);
    expect(knownDevice(c, 'alice@example.com', T + DAY)).toBeTruthy();
    expect(knownDevice(c, 'bob@example.com', T + DAY)).toBeNull();
  });

  it('refuses a changed, old, future or foreign value', () => {
    const c = rememberDevice(undefined, 'a@b.c', T);
    const [at, nonce, sig] = c.split('.');
    for (const bad of [
      '',
      'x',
      `${at}.${nonce}`,
      `${Number(at) + 1}.${nonce}.${sig}`,
      `${at}.${'A'.repeat(22)}.${sig}`,
      `${at}.${nonce}.${'A'.repeat(43)}`,
      `${at}.${nonce}.${sig}.x`,
      'x'.repeat(100_000),
    ]) {
      expect(knownDevice(bad, 'a@b.c', T)).toBeNull();
    }
    expect(knownDevice(c, 'a@b.c', T + 181 * DAY)).toBeNull();
    expect(knownDevice(c, 'a@b.c', T - DAY)).toBeNull();
  });

  it('keeps one entry a person, the newest five, and their own nonce', () => {
    let c = rememberDevice(undefined, 'p0@x.y', T);
    const first = knownDevice(c, 'p0@x.y', T);
    for (let i = 1; i < 5; i++) c = rememberDevice(c, `p${i}@x.y`, T + i);
    expect(c.split('~')).toHaveLength(5);
    c = rememberDevice(c, 'p0@x.y', T + 10);
    expect(c.split('~')).toHaveLength(5);
    expect(knownDevice(c, 'p0@x.y', T + 10)).toBe(first);
    c = rememberDevice(c, 'p5@x.y', T + 11);
    expect(c.split('~')).toHaveLength(5);
    expect(knownDevice(c, 'p1@x.y', T + 11)).toBeNull();
  });
});
