/**
 * The second look (`:` `|` `·` `_` read as a space) on ordinary dates and
 * times, and on cards that have one beside them.
 */
import { describe, expect, it } from 'vitest';

import { containsSensitiveData } from './sensitive';

const two = (n: number) => String(n).padStart(2, '0');
const arabic = (s: string) =>
  s.replace(/[0-9]/g, (d) => String.fromCodePoint(0x660 + Number(d)));

describe('dates and times are not a card', () => {
  it.each([
    'Can we meet 01/12/2026 09:00 - 10:00?',
    'transfer done 01/11/2026 09:15:30',
    'photo 20261201_091505.jpg',
  ])('%s', (t) => expect(containsSensitiveData(t)).toBe(false));

  it('a seeded sweep of messages', () => {
    let seed = 20261125;
    const rnd = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return (seed >> 16) % n;
    };
    const hit: string[] = [];
    let n = 0;
    for (let k = 0; k < 1000; k++) {
      const [d, m, y] = [two(1 + rnd(28)), two(1 + rnd(12)), 2024 + rnd(6)];
      const date = [
        `${d}/${m}/${y}`,
        `${y}-${m}-${d}`,
        `${d}.${m}.${y}`,
        `${d}-${m}-${y % 100}`,
      ][rnd(4)]!;
      const at = () =>
        `${two(rnd(24))}:${two(rnd(60))}${rnd(2) ? `:${two(rnd(60))}` : ''}`;
      const half = () => ['', ' am', 'pm'][rnd(3)]!;
      const sep = [' - ', ' | ', ' ', ' / ', '-', ' · '][rnd(6)]!;
      const text = [
        `Can we meet ${date} ${at()}${sep}${at()}?`,
        `transfer done ${date} ${at()}`,
        `${at()}${half()}${sep}${at()}${half()} ${date}`,
        `${date} | ${at()}${half()}${sep}${at()} ok`,
        `date: ${date}: ${at()}${sep}${at()}`,
      ][rnd(5)]!;
      for (const t of [text, arabic(text)]) {
        n++;
        if (containsSensitiveData(t)) hit.push(t);
      }
    }
    expect(n).toBeGreaterThanOrEqual(500);
    expect(hit).toEqual([]);
  });

  const cards = [':', '|', '_', '·', ' : '].map((s) =>
    ['4111', '1111', '1111', '1111'].join(s)
  );
  it.each(
    [...cards, '41:11:11:11:11:11:11:11'].flatMap((card) =>
      [
        card,
        `${card} 12/28`,
        `${card} 12/2028`,
        `card ${card} 01/12/2026`,
        `01/12/2026 ${card}`,
        `09:15 ${card} 10:30:00`,
        `2026-12-01 09:15:30 ${card}`,
      ].flatMap((t) => [t, arabic(t)])
    )
  )('still sees %s', (t) => expect(containsSensitiveData(t)).toBe(true));
});

describe('65,536 characters never hold the event loop', () => {
  it.each([
    ['times', '11:'],
    ['times with halves', '9:00 p.'],
    ['days', '01/'],
    ['dates', '01.12.2026-'],
    ['years', '2026-12-'],
    ['stamps', '20261201_'],
    ['expiries', '12 /'],
    ['digits', '1'],
  ])('%s', (_label, unit) => {
    const text = unit.repeat(Math.ceil(65_536 / unit.length));
    const t0 = performance.now();
    containsSensitiveData(text);
    expect(performance.now() - t0).toBeLessThan(2000);
  });
});
