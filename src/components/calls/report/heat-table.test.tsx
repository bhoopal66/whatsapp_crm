import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../../messages/en.json';
import { CALL_MATRIX_FIXTURE as M } from '@/lib/pbx/call-matrix.fixture';
import type { CallMatrix } from '@/lib/pbx/call-matrix';
import { addDays, readCallReportParams } from '@/lib/pbx/call-matrix-params';
import { matrixView } from '@/lib/pbx/call-matrix-view';
import { HeatTable } from './heat-table';
import { canOpen, cellSlot, rowSlot } from './slots';

const days = (first: string, n: number) =>
  Array.from({ length: n }, (_, i) => addDays(first, i));
const WEEK: CallMatrix = {
  ...M,
  range: { ...M.range, view: 'week', days: days('2026-11-23', 7) },
};
const MONTH: CallMatrix = {
  ...M,
  range: {
    ...M.range,
    view: 'month',
    bucket: 'day',
    days: days('2026-11-01', 30),
  },
  cells: M.cells.map((c) => ({ ...c, d: 22, h: null })),
};

function render(
  m: CallMatrix,
  qs = '',
  expanded: string[] = [],
  plain = false
) {
  const q = new URLSearchParams(qs);
  const params = readCallReportParams((k) => q.get(k));
  const view = matrixView(m, params, { nowHour: 14 });
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <HeatTable
        matrix={m}
        view={view}
        params={params}
        nowHour={14}
        onSlot={vi.fn()}
        onSort={vi.fn()}
        expanded={new Set(expanded)}
        onToggle={vi.fn()}
        plain={plain}
      />
    </NextIntlClientProvider>
  );
  const headers = html.match(/<th scope="col"/g)!.length;
  const rows = html
    .split('</tfoot>')[0]
    .split(/<tr/)
    .slice(1)
    .map((tr) =>
      tr
        .replace(/^[^>]*>/, '')
        .replace(/<[^>]+>/g, '|')
        .split('|')
        .filter(Boolean)
    );
  const row = (name: string) => rows.find((r) => r.includes(name))!;
  return { html, headers, row, rows, view };
}

describe('HeatTable, a day', () => {
  const { html, headers, row } = render(M);

  it('has a sticky header row and first column, every header sortable', () => {
    // Employee, hours 7–19, made, talk, rate, first, last.
    expect(headers).toBe(1 + 13 + 5);
    expect(html.match(/<th scope="col"[^>]*sticky top-0/g)).toHaveLength(
      headers
    );
    expect(html).toMatch(/<th scope="col"[^>]*start-0 z-30/);
    const names = html.match(/<th scope="row"[^>]*>/g)!;
    expect(names.every((th) => /sticky start-0/.test(th))).toBe(true);
    expect(html.match(/aria-sort="descending"/g)).toHaveLength(1);
    expect(html.match(/aria-sort="none"/g)).toHaveLength(headers - 1);
    expect(html).toContain('aria-label="Sort by 09:00–10:00"');
  });

  it('writes calls and minutes in a cell, shaded by its share', () => {
    const cell = html.match(
      /<button[^>]*aria-label="Ahmed, 09:00–10:00[^>]*>.*?<\/button>/
    )![0];
    expect(cell).toContain(
      'aria-label="Ahmed, 09:00–10:00: 12 made, 9 connected, 3 incoming, 1 missed, 24m talk"'
    );
    expect(cell).toContain('var(--primary)_50%');
    expect(cell).toMatch(/>12<.*>24m</);
    const small = html.match(/<button[^>]*aria-label="Cara, 07:00[^>]*>/)![0];
    expect(small).toContain('var(--primary)_8%');
  });

  it('gives an empty hour a label and no button; a later hour nothing', () => {
    expect(html).toMatch(/<td[^>]*aria-label="Bilal, 09:00–10:00: no calls"/);
    expect(html).not.toContain('Bilal, 15:00');
    expect(html).toContain('Bilal, 14:00');
  });

  it('sums teams and everything', () => {
    // Isolated, or an Arabic line would read "2 · Lina".
    expect(row('Alpha')).toContain('Leader: \u2068Lina\u2069 · 2 people');
    expect(row('Alpha').slice(-5)).toEqual([
      '22',
      '25m',
      '68%',
      '07:30',
      '10:40',
    ]);
    expect(row('Total').slice(-5, -2)).toEqual(['31', '30m', '58%']);
    expect(html).toContain('No team');
  });

  it('lists the unassigned calls without a way in', () => {
    const tr = html
      .split('<tr')
      .find((x) => x.includes(en.CallReports.table.unassigned))!;
    expect(tr).not.toContain('<button');
    expect(tr).toContain('2 missed');
    const total = html.split('<tfoot')[1].split('</tfoot')[0];
    expect(total).not.toContain('<button');
  });
});

describe('HeatTable on paper', () => {
  it('has the same cells and shades, and no button (none repeats on the next page)', () => {
    for (const qs of ['', 'rows=teams', 'metric=talk']) {
      const screen = render(M, qs);
      const paper = render(M, qs, [], true);
      expect(screen.html).toContain('<button');
      expect(paper.html).not.toContain('<button');
      const shades = (html: string) =>
        html.match(/bg-\[color-mix[^"\s]*(?=[^>]*>(?:<span))/g);
      expect(shades(paper.html)).toEqual(shades(screen.html));
      expect(shades(paper.html)!.length).toBeGreaterThan(2);
      const text = (html: string) => html.replace(/<[^>]+>/g, '|');
      expect(text(paper.html).split('|').filter(Boolean)).toEqual(
        text(screen.html).split('|').filter(Boolean)
      );
    }
  });
});

describe('HeatTable, other periods', () => {
  it('a week by day has the average and the change', () => {
    const { headers, row, html } = render(WEEK);
    expect(headers).toBe(1 + 7 + 5);
    expect(html).toContain('Ahmed, Monday, November 23: 22 made');
    expect(row('Ahmed').slice(-2)).toEqual(['22', '+10%']);
    expect(html).not.toContain('Bilal, Tuesday');
  });
  it('a week by hour keeps the hours', () => {
    const { headers, html } = render(WEEK, 'by=hour&metric=talk');
    expect(headers).toBe(1 + 13 + 5);
    expect(html).toContain('var(--chart-2)_50%');
  });
  it('a month shows the metric alone, by day or by week', () => {
    const { headers, html } = render(MONTH, 'metric=missed');
    expect(headers).toBe(1 + 30 + 6);
    expect(html).toContain('var(--destructive)_50%');
    const weeks = render(MONTH, 'by=week');
    expect(weeks.headers).toBe(1 + 6 + 5);
    expect(weeks.html).toContain('Week 5');
  });
  it('teams show their own sums and open to their people', () => {
    const closed = render(M, 'rows=teams');
    expect(closed.html).not.toContain('Ahmed');
    expect(closed.html).toContain('aria-expanded="false"');
    expect(closed.row('Alpha').slice(-7)).toEqual([
      '2',
      '1',
      '22',
      '25m',
      '68%',
      '11',
      '+10%',
    ]);
    const key = closed.view.groups[0].key;
    const open = render(M, 'rows=teams', [key]);
    expect(open.html).toContain('aria-expanded="true"');
    expect(open.html).toContain('Ahmed');
    expect(open.html).not.toContain('Cara,');
  });
});

describe('slots', () => {
  const params = readCallReportParams(() => null);
  it('is one hour of a day, an hour over a week, a day, or the period', () => {
    const day = matrixView(M, params);
    const ahmed = day.groups[0].rows[0];
    const nine = day.columns.find((c) => c.hour === 9)!;
    expect(cellSlot(M, ahmed, nine, 'x')).toEqual({
      title: 'x',
      userIds: [M.people[0].userId],
      from: '2026-11-23T05:00:00.000Z',
      to: '2026-11-23T06:00:00.000Z',
      self: false,
    });
    expect(cellSlot(WEEK, ahmed, nine, 'x')).toMatchObject({
      from: WEEK.range.from,
      to: WEEK.range.to,
      hours: [9],
      // That hour of each day so far; those to come have no calls.
      windows: [
        { from: '2026-11-23T05:00:00.000Z', to: '2026-11-23T06:00:00.000Z' },
      ],
    });
    const tue = matrixView(WEEK, params).columns[1];
    expect(cellSlot(WEEK, ahmed, tue, 'x')).toMatchObject({
      from: '2026-11-23T20:00:00.000Z',
      to: '2026-11-24T20:00:00.000Z',
    });
    expect(rowSlot(M, day.groups[0].subtotal, 'x').userIds).toHaveLength(2);
    expect(canOpen(day.unassigned!)).toBe(false);
  });
});
