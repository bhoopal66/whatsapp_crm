import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../../messages/en.json';
import { CALL_MATRIX_FIXTURE as M } from '@/lib/pbx/call-matrix.fixture';
import type { CallMatrix } from '@/lib/pbx/call-matrix';
import { readCallReportParams } from '@/lib/pbx/call-matrix-params';
import { matrixView } from '@/lib/pbx/call-matrix-view';
import type { MatrixState } from './use-call-matrix';

const h = vi.hoisted(() => ({
  search: '',
  state: {} as Partial<MatrixState>,
  asked: undefined as string | null | undefined,
}));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(h.search),
  usePathname: () => '/calls/report',
  useRouter: () => ({ replace: () => {}, back: () => {} }),
}));
vi.mock('@/components/calls/call-stats-report', () => ({
  CallStatsReport: ({ embedded }: { embedded?: boolean }) => (
    <div>analysis embedded={String(embedded)}</div>
  ),
}));
vi.mock('./use-call-matrix', () => ({
  useCallMatrix: (query: string | null) => {
    h.asked = query;
    return {
      query,
      matrix: null,
      at: Date.parse('2026-11-23T10:15:00Z'),
      error: null,
      loading: false,
      refresh: () => {},
      ...h.state,
    };
  },
}));

const { CallReports } = await import('./call-reports');
const { ReportBody } = await import('./report-body');

function render(search: string, state: Partial<MatrixState> = {}) {
  h.search = search;
  h.state = state;
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <CallReports />
    </NextIntlClientProvider>
  );
}
const has = (html: string, label: string) =>
  html.includes(`aria-label="${label}"`);
const tabOf = (html: string) =>
  /aria-current="page"[^>]*>([^<]+)</.exec(html)?.[1];
const LEADER: CallMatrix = {
  ...M,
  scope: 'team',
  teams: [M.teams[0]],
  people: M.people.slice(0, 2),
  unassigned: null,
};
const SELF: CallMatrix = {
  ...M,
  scope: 'self',
  teams: [],
  people: [M.people[0]],
  cells: M.cells.filter((c) => c.p === 0),
  unassigned: null,
};

beforeEach(() => {
  h.asked = undefined;
});

describe('CallReports: who sees which controls', () => {
  it('admin: teams, search, everything', () => {
    const html = render('', { matrix: M });
    expect(has(html, 'Rows')).toBe(true);
    expect(has(html, 'Team')).toBe(true);
    expect(has(html, 'Search name or extension')).toBe(true);
    expect(html).toContain('Hide people without calls');
    expect(html).toContain('Export CSV');
    expect(html).toContain('Updated 14:15');
    expect(has(html, 'Hours')).toBe(true);
    expect(has(html, 'Columns')).toBe(false);
    expect(tabOf(html)).toBe('Daily');
    expect(html).toMatch(
      /<h2[^>]*>Monday, November 23, 2026<span[^>]*>so far</
    );
  });

  it('a leader of one team: their people, no team choice', () => {
    const html = render('', { matrix: LEADER });
    expect(has(html, 'Rows')).toBe(false);
    expect(has(html, 'Team')).toBe(false);
    expect(has(html, 'Search name or extension')).toBe(true);
    expect(html).not.toContain('Cara');
  });

  it('anyone else: their own figures, no controls for people', () => {
    const html = render('q=nobody', { matrix: SELF });
    expect(has(html, 'Rows')).toBe(false);
    expect(has(html, 'Team')).toBe(false);
    expect(has(html, 'Search name or extension')).toBe(false);
    expect(html).not.toContain('Hide people without calls');
    expect(html).toContain('Ahmed');
  });

  it('a week and a month choose their columns', () => {
    expect(has(render('tab=week', { matrix: M }), 'Columns')).toBe(true);
    expect(has(render('tab=week', { matrix: M }), 'Hours')).toBe(false);
    expect(has(render('tab=week&by=hour', { matrix: M }), 'Hours')).toBe(true);
    expect(render('tab=month', { matrix: M })).toContain('By week');
  });

  it('cannot go to a period which has not begun', () => {
    const next = (html: string) =>
      /<button(?=[^>]*aria-label="Next period")[^>]*>/.exec(html)![0];
    expect(next(render('', { matrix: M }))).toContain('disabled=""');
    expect(next(render('date=2026-11-22', { matrix: M }))).not.toContain(
      'disabled=""'
    );
  });
});

describe('CallReports: states', () => {
  it('a skeleton at first', () => {
    expect(render('', { loading: true })).toContain('Loading the call report');
    expect(render('', { query: null })).toContain('Loading the call report');
  });

  it.each([
    ['forbidden', 'You can’t view this call report', false],
    ['migration', 'The call report needs a database update', false],
    ['failed', 'Couldn’t load the call report', true],
  ] as const)('%s', (error, text, retry) => {
    const html = render('', { error });
    expect(html).toContain(text);
    expect(html.includes('Retry')).toBe(retry);
    expect(html).not.toContain('Export CSV');
  });

  it('shows the last figures when a refresh fails', () => {
    const html = render('', { matrix: M, error: 'failed' });
    expect(html).toContain('Couldn’t refresh; showing 14:15');
    expect(html).toContain('Ahmed');
  });

  it('keeps the old figures, out of reach, while others load', () => {
    const html = render('tab=week', { matrix: M, query: 'old', loading: true });
    expect(html).toContain('Ahmed');
    expect(html).toMatch(/inert="" aria-busy="true"/);
    expect(html).not.toContain('Updated');
    expect(render('', { matrix: M })).not.toContain('inert=""');
  });

  it('a filter which leaves nobody can be cleared', () => {
    const html = render('q=zzz', { matrix: M });
    expect(html).toContain('Nobody matches this team and search.');
    expect(html).toContain('Clear the filters');
    const nobody = render('', {
      matrix: { ...M, people: [], cells: [], unassigned: null },
    });
    expect(nobody).toContain('Nobody here has a phone extension');
    expect(nobody).not.toContain('Clear the filters');
  });

  it('says how many are hidden', () => {
    const params = readCallReportParams(() => null);
    const body = (hideEmpty: boolean) =>
      renderToStaticMarkup(
        <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
          <ReportBody
            matrix={M}
            view={matrixView(M, params, { hideEmpty, nowHour: 14 })}
            params={params}
            nowHour={14}
            onSlot={() => {}}
            onSort={() => {}}
            expanded={new Set()}
            onToggle={() => {}}
            hideEmpty={hideEmpty}
            onShowHidden={() => {}}
            onClear={() => {}}
            onTeam={() => {}}
          />
        </NextIntlClientProvider>
      );
    expect(body(true)).toContain('2 people without calls hidden');
    expect(body(true)).toContain('>Show</button>');
    expect(body(false)).not.toContain('without calls hidden');
  });

  it('lists first and last calls for the people the filters keep', () => {
    const [ahmed, bilal, cara, dan] = M.people;
    const at = (userId: string, first: string, last: string) => ({
      userId,
      day: '2026-11-23',
      firstAt: `2026-11-23T${first}:00.000Z`,
      lastAt: `2026-11-23T${last}:00.000Z`,
      lastEnd: `2026-11-23T${last}:00.000Z`,
      calls: 1,
      internal: 1,
    });
    // Bilal has no outside call, only one with a colleague.
    const withTimes: CallMatrix = {
      ...M,
      workTimes: {
        scope: 'workspace',
        days: [
          at(ahmed.userId, '05:00', '14:00'),
          at(bilal.userId, '06:00', '06:00'),
          at(cara.userId, '05:30', '13:00'),
        ],
      },
      workTimesError: null,
    };
    const section = (qs: string, hideEmpty: boolean) => {
      const q = new URLSearchParams(qs);
      const params = readCallReportParams((k) => q.get(k));
      const html = renderToStaticMarkup(
        <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
          <ReportBody
            matrix={withTimes}
            view={matrixView(withTimes, params, { hideEmpty, nowHour: 14 })}
            params={params}
            nowHour={14}
            onSlot={() => {}}
            onSort={() => {}}
            expanded={new Set()}
            onToggle={() => {}}
            hideEmpty={hideEmpty}
            onShowHidden={() => {}}
            onClear={() => {}}
            onTeam={() => {}}
          />
        </NextIntlClientProvider>
      );
      const part = html
        .split('<section')
        .find((x) => x.includes('First and last calls'));
      expect(part).toBeDefined();
      return part!;
    };
    const names = (part: string) =>
      [ahmed, bilal, cara, dan].filter((p) => part.includes(`>${p.name}<`));

    expect(names(section('', false))).toEqual([ahmed, bilal, cara, dan]);
    // One team: the other team's people are not listed.
    expect(names(section(`team=${cara.teamId}`, false))).toEqual([cara]);
    expect(names(section('q=bil', false))).toEqual([bilal]);
    // The table hides Bilal (no outside call); the section keeps him for
    // his internal call and hides only Dan.
    const hidden = section('', true);
    expect(names(hidden)).toEqual([ahmed, bilal, cara]);
    expect(hidden).toContain('1 person without calls hidden');
  });

  it('asks for the days of a custom period', () => {
    const html = render('tab=custom', { query: null });
    expect(h.asked).toBeNull();
    expect(html).toContain('Pick the first and last day, then Apply');
    expect(has(html, 'Previous period')).toBe(false);
    render('tab=custom&from=2026-11-01&to=2026-11-10');
    expect(h.asked).toContain('from=2026-11-01&to=2026-11-10');
  });

  it('opens Analysis, and the links of before the tabs there too', () => {
    for (const qs of ['tab=analysis', 'period=week', 'user=everyone']) {
      const html = render(qs);
      expect(tabOf(html)).toBe('Analysis');
      expect(html).toContain('analysis embedded=true');
      expect(h.asked).toBeNull();
      expect(has(html, 'Colour by')).toBe(false);
    }
    expect(tabOf(render(''))).toBe('Daily');
  });
});
