import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../../messages/en.json';
import { CALL_MATRIX_FIXTURE as M } from '@/lib/pbx/call-matrix.fixture';
import type { CallMatrix } from '@/lib/pbx/call-matrix';
import { addDays } from '@/lib/pbx/call-matrix-params';
import type { CallWorkDay } from '@/lib/pbx/call-work-times';
import { WorkTimes } from './work-times';

const [ADA, BILAL, CARA, DAN] = M.people;

const day = (
  userId: string,
  date: string,
  first: string,
  last: string,
  end: string,
  calls: number,
  internal = 0
): CallWorkDay => ({
  userId,
  day: date,
  firstAt: `${date}T${first}:00.000Z`,
  lastAt: `${date}T${last}:00.000Z`,
  lastEnd: `${date}T${end}:00.000Z`,
  calls,
  internal,
});

// The fixture's day is 2026-11-23 in Dubai (UTC+4).
const DAY: CallMatrix = {
  ...M,
  workTimes: {
    scope: 'workspace',
    days: [
      day(ADA.userId, '2026-11-23', '05:02', '14:47', '14:55', 41, 3),
      day(BILAL.userId, '2026-11-23', '06:30', '13:10', '13:10', 1),
    ],
  },
  workTimesError: null,
};
const WEEK: CallMatrix = {
  ...M,
  range: {
    ...M.range,
    view: 'week',
    bucket: 'day',
    days: Array.from({ length: 7 }, (_, i) => addDays('2026-11-23', i)),
    today: '2026-11-25',
  },
  workTimes: {
    scope: 'workspace',
    days: [
      day(ADA.userId, '2026-11-23', '05:00', '14:00', '14:05', 10),
      day(ADA.userId, '2026-11-24', '05:30', '13:00', '13:20', 5, 1),
      day(ADA.userId, '2026-11-25', '06:00', '12:00', '12:00', 2),
    ],
  },
  workTimesError: null,
};

function render(matrix: CallMatrix, hideEmpty = false) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <WorkTimes
        matrix={matrix}
        people={matrix.people}
        hideEmpty={hideEmpty}
        onShowHidden={() => {}}
      />
    </NextIntlClientProvider>
  );
}

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
/** The row of a person: the text of its cells. */
const row = (html: string, name: string) => {
  const line = html.split('<tr').find((r) => r.includes(`>${name}<`));
  return line ? text(`<tr${line}`) : null;
};

describe('WorkTimes, one day', () => {
  it('lists each person with their first and last call in the zone', () => {
    const html = render(DAY);
    expect(html).toContain('First and last calls');
    for (const heading of [
      'First call',
      'Last call',
      'Finished',
      'First to finish',
      'Calls',
    ])
      expect(html).toContain(heading);
    // 05:02Z is 09:02 in Dubai; the last call started 18:47, ended 18:55.
    expect(row(html, ADA.name!)).toContain(
      '09:02 18:47 18:55 9h 53m 41 (3 internal)'
    );
    expect(row(html, BILAL.name!)).toContain('10:30 17:10 17:10 6h 40m 1');
    expect(row(html, BILAL.name!)).not.toContain('internal');
  });

  it('shows the people without calls, unless they are hidden', () => {
    const html = render(DAY);
    expect(row(html, CARA.name!)).toContain('No calls');
    expect(row(html, DAN.name!)).toContain('No calls');
    expect(html).not.toContain('without calls hidden');

    const hidden = render(DAY, true);
    expect(row(hidden, CARA.name!)).toBeNull();
    expect(row(hidden, ADA.name!)).not.toBeNull();
    expect(hidden).toContain('2 people without calls hidden');
    expect(hidden).toContain('>Show</button>');
  });

  it('marks an end that fell after midnight', () => {
    const html = render({
      ...DAY,
      workTimes: {
        scope: 'workspace',
        // The last call started 23:50 in Dubai and ended 00:20.
        days: [day(ADA.userId, '2026-11-23', '05:02', '19:50', '20:20', 7)],
      },
    });
    expect(row(html, ADA.name!)).toContain('09:02 23:50 00:20 +1 15h 18m 7');
    expect(html).toContain('Ended on a later day');
    // An end on the day itself carries no mark.
    expect(row(render(DAY), ADA.name!)).not.toContain('+1');
  });

  it('says so when nobody called', () => {
    const html = render({
      ...DAY,
      workTimes: { scope: 'workspace', days: [] },
    });
    expect(row(html, ADA.name!)).toContain('No calls');
    const hidden = render(
      { ...DAY, workTimes: { scope: 'workspace', days: [] } },
      true
    );
    expect(hidden).toContain('Nobody made or took a call in this period.');
    expect(hidden).not.toContain('Export times');
  });
});

describe('WorkTimes, several days', () => {
  it('shows the usual times and a cell per day', () => {
    const html = render(WEEK);
    for (const heading of [
      'Usual first call',
      'Usual last call',
      'Days with calls',
    ])
      expect(html).toContain(heading);
    expect(html).not.toContain('First to finish');
    // Ada: 09:00, 09:30, 10:00 and 18:00, 17:00, 16:00 in Dubai.
    expect(row(html, ADA.name!)).toContain('09:30 17:00 3');
    expect(html).toContain(
      `${ADA.name}, Tuesday, November 24: first call 09:30, last call 17:00, finished 17:20, 5 calls`
    );
    expect(html).toContain(`${BILAL.name}, Monday, November 23: no calls`);
    expect(html).toContain(
      'Each day shows the first call above and the last call below.'
    );
  });

  it('leaves the days still to come empty', () => {
    const html = render(WEEK);
    // Today is the 25th: the 26th is neither a call nor an absence.
    expect(html).toContain(`${BILAL.name}, Wednesday, November 25: no calls`);
    expect(html).not.toContain('November 26: no calls');
  });
});

describe('WorkTimes without its figures', () => {
  it('names the missing migration, or a failed read', () => {
    const before = render({
      ...M,
      workTimes: null,
      workTimesError: 'migration',
    });
    expect(before).toContain(
      'First and last calls need database migration 397.'
    );
    expect(before).not.toContain('<table');
    const failed = render({ ...M, workTimes: null, workTimesError: 'failed' });
    expect(failed).toContain('Couldn’t load the first and last calls.');
  });

  it('is absent from an answer of before the section', () => {
    expect(render(M)).toBe('');
  });
});
