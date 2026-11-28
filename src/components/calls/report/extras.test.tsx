import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import React, { type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import en from '../../../../messages/en.json';
import { CALL_MATRIX_FIXTURE as M } from '@/lib/pbx/call-matrix.fixture';
import {
  callBoards,
  matrixView,
  weekdayHourGrid,
} from '@/lib/pbx/call-matrix-view';
import {
  EMPTY_SLOT_LIST,
  hourBars,
  trendPoints,
  type SlotCall,
  type SlotList,
} from '@/lib/pbx/call-report-extras';
import { CallBoards } from './boards';
import { PrintSheet } from './print-table';
import { SlotCallList } from './slot-calls';
import { HourPattern, PersonFigures, SlotSheet } from './slot-sheet';
import { TeamCompare } from './team-compare';
import { CallTrend } from './trend-chart';
import { WeekdayHourGrid } from './weekday-hour-grid';

// Static renders: the node environment has no DOM. What the sheet loads
// and when it stops is in lib/pbx/call-report-extras.test.ts.

const render = (node: ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      {node}
    </NextIntlClientProvider>
  );
const view = matrixView(M, {
  by: 'day',
  hours: 'work',
  team: null,
  q: '',
  metric: 'made',
  rows: 'teams',
  sort: null,
});
const call = (over: Partial<SlotCall>) =>
  ({
    id: 'a',
    direction: 'outbound',
    status: 'answered',
    startedAt: '2026-11-23T06:05:00Z',
    answeredAt: '2026-11-23T06:05:10Z',
    talkSeconds: 65,
    remoteNumber: '+971500000001',
    contactId: 'c1',
    contactName: 'Falcon LLC',
    userName: 'Ahmed',
    disposition: 'interested',
    ...over,
  }) as SlotCall;
const list = (over: Partial<SlotList>) =>
  render(
    <SlotCallList
      list={{ ...EMPTY_SLOT_LIST, status: 'ready', ...over }}
      timeZone="Asia/Dubai"
      oneDay
      showPerson
      onMore={() => {}}
    />
  );

describe('SlotCallList', () => {
  it('shows a call with the local time, its outcome and the customer', () => {
    const html = list({ calls: [call({})] });
    expect(html).toContain('href="/contacts/c1"');
    expect(html).toContain('Falcon LLC');
    expect(html).not.toContain('+971500000001');
    expect(html).toMatch(/10:05/);
    expect(html).toContain('Answered');
    expect(html).toContain('1m 05s');
    expect(html).toContain('Listed by when the call started');
    expect(html).not.toContain('Load more');
  });
  it('marks a missed call and has no link without a customer', () => {
    const html = list({
      calls: [
        call({
          direction: 'inbound',
          status: 'no_answer',
          answeredAt: null,
          talkSeconds: 0,
          contactId: null,
          contactName: null,
        }),
      ],
      next: { window: 0, after: { startedAt: 'x', id: 'a' } },
    });
    expect(html).toContain('text-destructive');
    expect(html).toContain('Missed');
    expect(html).toContain('+971500000001');
    expect(html).not.toContain('href=');
    expect(html).toContain('Load more');
  });
  it('says loading, empty, failed and cut', () => {
    expect(list({ status: 'loading' })).toContain('Loading the calls');
    expect(list({})).toContain('No calls here');
    const failed = list({ status: 'failed' });
    expect(failed).toContain('Couldn’t load the calls');
    expect(failed).toContain('Try again');
    expect(failed).not.toContain('No calls here');
    const cut = list({
      cut: true,
      next: { window: 0, after: { startedAt: 'x', id: 'a' } },
    });
    expect(cut).toContain('0 calls found so far');
    expect(cut).toContain('Load more');
    expect(cut).not.toContain('No calls here');
  });
});

describe('the slot sheet', () => {
  it('is closed without a slot', () => {
    expect(
      render(<SlotSheet slot={null} matrix={M} onClose={() => {}} />)
    ).toBe('');
  });
  it('shows one person’s figures and hours', () => {
    const html = render(<PersonFigures person={M.people[0]} matrix={M} />);
    expect(html).toContain('Calls made');
    expect(html).toContain('25m 00s');
    expect(html).toContain('1m 15s');
    const hours = render(
      <HourPattern bars={hourBars(M, [M.people[0].userId])!} marked={[10]} />
    );
    expect(hours).toContain('09:00: 15 calls, 24m talk');
    expect(hours).toContain('bg-primary/35');
  });
});

describe('CallBoards', () => {
  const boards = callBoards(M, view);
  it('ranks people and says why one needs attention', () => {
    const html = render(
      <CallBoards boards={boards} matrix={M} onPerson={() => {}} />
    );
    expect(html).toContain('Most calls made');
    expect(html).toContain('101 · Alpha');
    expect(html).toContain('25m');
    expect(html).toContain('Bilal');
    expect(html).toContain('No calls');
  });
  it('shows nothing for one’s own report', () => {
    expect(
      render(
        <CallBoards
          boards={boards}
          matrix={{ ...M, scope: 'self' }}
          onPerson={() => {}}
        />
      )
    ).toBe('');
  });
});

describe('the charts', () => {
  it('compares two teams or more', () => {
    const rows = view.groups.map((g) => g.subtotal);
    const html = render(
      <TeamCompare teams={rows} metric="made" onTeam={() => {}} />
    );
    expect(html).toContain('Alpha');
    expect(html).toContain('2 members · 1 with calls');
    expect(html).toContain('11 per person');
    expect(html).toContain('No team');
    expect(
      render(
        <TeamCompare teams={rows.slice(0, 1)} metric="made" onTeam={() => {}} />
      )
    ).toBe('');
  });
  it('names the weekdays and hours of the grid', () => {
    const html = render(
      <WeekdayHourGrid
        grid={weekdayHourGrid(M, view.indexes, [9, 10])}
        hours={[9, 10]}
        metric="made"
      />
    );
    expect(html).toContain('Monday 09:00: 20 made, 3 incoming, 1 missed');
    expect(html).toContain('>Sun<');
    expect(html).toContain('var(--primary)_50%');
  });
  it('gives the trend as a table too, by hour for one day', () => {
    const html = render(
      <CallTrend data={trendPoints(M, view.indexes, [9, 10])} metric="made" />
    );
    expect(html).toContain('Calls per hour');
    expect(html).toContain('09:00</th><td>20</td>');
    const days = trendPoints(
      { ...M, range: { ...M.range, bucket: 'day' } },
      view.indexes,
      []
    );
    expect(render(<CallTrend data={days} metric="talk" />)).toContain(
      'Calls per day'
    );
    expect(render(<CallTrend data={[]} metric="made" />)).toContain(
      'No calls in this period'
    );
  });
});

describe('printing', () => {
  it('puts the table under its title', () => {
    expect(
      render(
        <PrintSheet title="Call report" subtitle="November">
          <table />
        </PrintSheet>
      )
    ).toBe(
      '<div id="call-report-print"><h1>Call report</h1><p>November</p><table></table></div>'
    );
  });
  it('never hides another page when it prints', () => {
    const css = readFileSync(
      join(process.cwd(), 'src/app/globals.css'),
      'utf8'
    );
    expect(css).toContain(
      'body:has(> #call-report-print) > :not(#call-report-print)'
    );
    expect(css).not.toMatch(/^\s*body > :not\(#call-report-print\)/m);
  });
});
