import { beforeEach, describe, expect, it, vi } from 'vitest';

// One event: read it, change it (the row, or one occurrence of a series
// moved out into a standalone copy), delete it (the row, or one
// occurrence). Changes go through the calendar_* RPCs, scripted per test
// (`db.rpc`); the route's job is the arguments it sends and how it maps
// the answers. `rls` stands in for the creator-only DELETE policy.

import { fakeSupabase, type FakeDb } from '../../test-db';

const mocks = vi.hoisted(() => ({ getCurrentAccount: vi.fn() }));

vi.mock('@/lib/auth/account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/account')>()),
  getCurrentAccount: mocks.getCurrentAccount,
}));

import { CHOOSE_VISIBLE } from '@/lib/auth/people-visibility';

import { DELETE, GET, PATCH } from './route';

const ME = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
const U1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const U2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ONE = '33333333-3333-4333-8333-333333333333';
const SERIES = '44444444-4444-4444-8444-444444444444';
const T1 = '2026-10-01T08:00:00.000Z';
const T2 = '2026-10-01T08:05:00.000Z';
// Mondays 09:00 Dubai (UTC+4): 05:00Z.
const OCC = '2026-10-12T05:00:00.000Z';
const EXCLUDED = '2026-10-19T05:00:00.000Z';

let db: FakeDb;

function eventRow(over: Record<string, unknown>) {
  return {
    account_id: 'acct-1',
    created_by: ME,
    title: 'Sync',
    description: null,
    location: 'Room 1',
    all_day: false,
    time_zone: 'Asia/Dubai',
    color: 'blue',
    visibility: 'attendees',
    reminders: [10],
    rrule: null,
    exdates: [],
    status: 'confirmed',
    created_at: T1,
    updated_at: T1,
    ...over,
  };
}

const ctx = (userId: string, role = 'agent') => ({
  role,
  userId,
  accountId: 'acct-1',
  supabase: fakeSupabase(db),
});
const params = (id: string) => ({ params: Promise.resolve({ id }) });
const get = (id = ONE) => GET(new Request('http://x'), params(id));
/** PATCH with `expectedUpdatedAt: T1` unless the body says otherwise. */
const patch = (body: Record<string, unknown>, id = ONE) =>
  PATCH(
    new Request('http://x', {
      method: 'PATCH',
      body: JSON.stringify({ expectedUpdatedAt: T1, ...body }),
    }),
    params(id)
  );
/** DELETE with `expectedUpdatedAt=T1` unless `stamp` says otherwise. */
const del = (id = ONE, query = '', stamp: string | null = T1) =>
  DELETE(
    new Request(
      `http://x/?${query}${stamp ? `&expectedUpdatedAt=${encodeURIComponent(stamp)}` : ''}`,
      { method: 'DELETE' }
    ),
    params(id)
  );

const rpcCalls = () => db.rpcCalls ?? [];
const STALE = { code: 'P0001', message: 'stale' };

const events = () => db.tables.calendar_events;
const find = (id: string) => events().find((r) => r.id === id)!;
const attendeesOf = (id: string) =>
  db.tables.calendar_event_attendees
    .filter((r) => r.event_id === id)
    .map((r) => [r.user_id, r.response]);

/** The organiser-only policies: the creator, and only them. */
const creatorOnly = (userId: string) => ({
  'calendar_events:update': (r: Record<string, unknown>) =>
    r.created_by === userId,
  'calendar_events:delete': (r: Record<string, unknown>) =>
    r.created_by === userId,
});

describe('/api/calendar/events/[id]', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    db = {
      visible: [U1, U2],
      tables: {
        calendar_events: [
          eventRow({
            id: ONE,
            start_at: '2026-10-10T05:00:00.000Z',
            end_at: '2026-10-10T06:00:00.000Z',
          }),
          eventRow({
            id: SERIES,
            title: 'Standup',
            start_at: '2026-10-05T05:00:00.000Z',
            end_at: '2026-10-05T05:30:00.000Z',
            rrule: 'FREQ=WEEKLY',
            exdates: [EXCLUDED],
          }),
        ],
        calendar_event_attendees: [
          {
            event_id: ONE,
            user_id: U1,
            response: 'accepted',
            responded_at: T1,
          },
          { event_id: SERIES, user_id: U1, response: 'accepted' },
          { event_id: SERIES, user_id: U2, response: 'declined' },
        ],
      },
    };
    mocks.getCurrentAccount.mockResolvedValue(ctx(ME));
  });

  describe('GET', () => {
    it('returns the event, its attendees and whether the caller may edit', async () => {
      const res = await get();
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.event).toMatchObject({ id: ONE, title: 'Sync' });
      // (The fake does not project columns; the route selects three.)
      expect(body.attendees).toEqual([
        expect.objectContaining({
          user_id: U1,
          response: 'accepted',
          responded_at: T1,
        }),
      ]);
      expect(body.canEdit).toBe(true);

      mocks.getCurrentAccount.mockResolvedValue(ctx(OTHER));
      expect((await (await get()).json()).canEdit).toBe(false);
    });

    it('lets the creator delete, without asking the database', async () => {
      expect((await (await get()).json()).canDelete).toBe(true);
      expect(rpcCalls()).toEqual([]);
    });

    it("asks the database whether an admin may delete somebody else's", async () => {
      mocks.getCurrentAccount.mockResolvedValue(ctx(OTHER, 'admin'));
      for (const data of [true, false]) {
        db.rpc = { calendar_event_can_remove: () => ({ data }) };
        db.rpcCalls = [];
        expect(await (await get()).json()).toMatchObject({
          canEdit: false,
          canDelete: data,
        });
        expect(rpcCalls()).toEqual([
          ['calendar_event_can_remove', { p_event: ONE }],
        ]);
      }
      // Before 278 the function is not there.
      db.rpc = {
        calendar_event_can_remove: () => ({ error: { code: 'PGRST202' } }),
      };
      const res = await get();
      expect(res.status).toBe(200);
      expect((await res.json()).canDelete).toBe(false);
    });

    it('never asks for anyone below admin', async () => {
      mocks.getCurrentAccount.mockResolvedValue(ctx(OTHER, 'team_leader'));
      db.rpc = { calendar_event_can_remove: () => ({ data: true }) };
      expect((await (await get()).json()).canDelete).toBe(false);
      expect(rpcCalls()).toEqual([]);
    });

    it('answers 404 for an event the caller cannot see, 400 for a bad id', async () => {
      expect((await get('55555555-5555-4555-8555-555555555555')).status).toBe(
        404
      );
      expect((await get('nope')).status).toBe(400);
    });
  });

  describe('PATCH a one-off event or a whole series', () => {
    beforeEach(() => {
      db.rpc = {
        calendar_update_event: (a) => ({
          data: { id: a.p_event, title: 'from the rpc' },
        }),
      };
    });

    it('sends only the changed keys and the attendee list, in one rpc', async () => {
      const res = await patch({ title: ' Review ', attendees: [U2] });
      expect(res.status).toBe(200);
      expect((await res.json()).event).toEqual({
        id: ONE,
        title: 'from the rpc',
      });
      expect(rpcCalls()).toEqual([
        [
          'calendar_update_event',
          {
            p_event: ONE,
            p_expected: T1,
            p_patch: { title: 'Review' },
            p_attendees: [U2],
          },
        ],
      ]);
      // Nothing is written outside the rpc.
      expect(find(ONE).title).toBe('Sync');
      expect(attendeesOf(ONE)).toEqual([[U1, 'accepted']]);
    });

    it('sends an empty patch for an attendees-only change, null attendees when none are sent', async () => {
      expect((await patch({ attendees: [U1, U2] })).status).toBe(200);
      expect((await patch({ color: 'red' })).status).toBe(200);
      expect(rpcCalls().map(([, a]) => [a.p_patch, a.p_attendees])).toEqual([
        [{}, [U1, U2]],
        [{ color: 'red' }, null],
      ]);
    });

    it('keeps whoever is on the event, and adds only people the organiser sees', async () => {
      db.visible = [ME];
      expect((await patch({ attendees: [U1] })).status).toBe(200);
      const res = await patch({ attendees: [U1, U2] });
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: CHOOSE_VISIBLE });
      expect(rpcCalls().map(([, a]) => a.p_attendees)).toEqual([[U1]]);
    });

    it('requires expectedUpdatedAt, and passes it on unchanged', async () => {
      for (const expectedUpdatedAt of [undefined, 'yesterday', 7]) {
        const res = await patch({ title: 'x', expectedUpdatedAt });
        expect(res.status).toBe(400);
      }
      expect(rpcCalls()).toEqual([]);

      const micro = '2026-10-01T08:00:00.123456+00:00';
      await patch({ title: 'x', expectedUpdatedAt: micro });
      expect(rpcCalls()[0][1].p_expected).toBe(micro);
    });

    it('moves the exdates with the series and recomputes its end', async () => {
      const winter = '2026-11-02T05:00:00.000Z';
      find(SERIES).exdates = [EXCLUDED, winter];
      // 09:00 Dubai → 09:00 London (BST until 25 October, GMT after).
      const res = await patch(
        {
          start: '2026-10-05T08:00:00Z',
          end: '2026-10-05T08:30:00Z',
          allDay: false,
          timeZone: 'Europe/London',
          scope: 'all',
        },
        SERIES
      );
      expect(res.status).toBe(200);
      expect(rpcCalls()[0][1].p_patch).toEqual({
        start_at: '2026-10-05T08:00:00.000Z',
        end_at: '2026-10-05T08:30:00.000Z',
        all_day: false,
        time_zone: 'Europe/London',
        exdates: ['2026-10-19T08:00:00.000Z', '2026-11-02T09:00:00.000Z'],
        // Open-ended: no end.
        series_end_at: null,
      });
    });

    describe('the cancelled dates when the start date moves', () => {
      // Mon–Fri 09:00 Dubai from Monday 2 November; Wednesday 2 December
      // is cancelled.
      const CANCELLED = '2026-12-02T05:00:00.000Z';
      const move = async (
        stored: string,
        day: string,
        body: Record<string, unknown> = {}
      ) => {
        Object.assign(find(SERIES), {
          start_at: '2026-11-02T05:00:00.000Z',
          end_at: '2026-11-02T05:30:00.000Z',
          rrule: stored,
          exdates: [CANCELLED],
        });
        const res = await patch(
          {
            start: `2026-11-${day}T06:00:00Z`,
            end: `2026-11-${day}T06:30:00Z`,
            allDay: false,
            timeZone: 'Asia/Dubai',
            scope: 'all',
            ...body,
          },
          SERIES
        );
        expect(res.status).toBe(200);
        return (rpcCalls()[0][1].p_patch as { exdates: string[] }).exdates;
      };
      const WORKDAYS = 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR';
      // The start moves from 09:00 to 10:00 as well.
      const sameDay = ['2026-12-02T06:00:00.000Z'];

      it('stay on their day when the series only starts later', async () => {
        expect(await move(WORKDAYS, '03')).toEqual(sameDay);
      });

      it('stay on their day when a daily series starts later', async () => {
        expect(await move('FREQ=DAILY', '03')).toEqual(sameDay);
      });

      it('stay on their day when a weekly series starts a week later', async () => {
        expect(await move('FREQ=WEEKLY;BYDAY=MO', '09')).toEqual(sameDay);
      });

      it('move with the days the rule moved by', async () => {
        expect(
          await move('FREQ=WEEKLY;BYDAY=MO,WE', '03', {
            rrule: 'FREQ=WEEKLY;BYDAY=TU,TH',
          })
        ).toEqual(['2026-12-03T06:00:00.000Z']);
      });

      it('move with a rule that takes its day from the start', async () => {
        expect(await move('FREQ=WEEKLY', '03')).toEqual([
          '2026-12-03T06:00:00.000Z',
        ]);
        db.rpcCalls = [];
        // Day 2 → day 30: over what every month has.
        expect(
          await move('FREQ=MONTHLY;BYMONTHDAY=2', '30', {
            rrule: 'FREQ=MONTHLY;BYMONTHDAY=30',
          })
        ).toEqual(['2026-12-30T06:00:00.000Z']);
      });

      it('move by a drag of every occurrence, the rule unchanged', async () => {
        expect(await move(WORKDAYS, '09', { moveSeries: true })).toEqual([
          '2026-12-09T06:00:00.000Z',
        ]);
      });

      it('a drag is not refused for a first date that already missed the rule', async () => {
        expect(
          await move('FREQ=WEEKLY;BYDAY=WE', '03', {
            rrule: 'FREQ=WEEKLY;BYDAY=TH',
            moveSeries: true,
          })
        ).toEqual(['2026-12-03T06:00:00.000Z']);
      });

      it('nor is one from a tab that does not say it is a drag', async () => {
        expect(
          await move('FREQ=WEEKLY;BYDAY=WE', '03', {
            rrule: 'FREQ=WEEKLY;BYDAY=TH',
          })
        ).toEqual(['2026-12-03T06:00:00.000Z']);
        db.rpcCalls = [];
        // A week later: the moved rule is the stored one, so none is sent.
        expect(await move('FREQ=WEEKLY;BYDAY=WE', '09')).toEqual([
          '2026-12-09T06:00:00.000Z',
        ]);
      });
    });

    describe('the cancelled dates the rule itself carries on', () => {
      /** Edits a series (dates at 09:00 Dubai); the cancelled days after. */
      const edit = async (
        [start, rule, ...cancelled]: string[],
        [day, newRule = rule]: string[],
        body: Record<string, unknown> = {}
      ) => {
        Object.assign(find(SERIES), {
          start_at: `${start}T05:00:00.000Z`,
          end_at: `${start}T05:30:00.000Z`,
          rrule: rule,
          exdates: cancelled.map((d) => `${d}T05:00:00.000Z`),
        });
        db.rpcCalls = [];
        const res = await patch(
          {
            start: `${day}T06:00:00Z`,
            end: `${day}T06:30:00Z`,
            allDay: false,
            timeZone: 'Asia/Dubai',
            rrule: newRule,
            scope: 'all',
            ...body,
          },
          SERIES
        );
        expect(res.status).toBe(200);
        const { exdates } = rpcCalls()[0][1].p_patch as { exdates: string[] };
        // The start moves from 09:00 to 10:00 as well.
        expect(exdates.filter((x) => !x.endsWith('T06:00:00.000Z'))).toEqual(
          []
        );
        return exdates.map((x) => x.slice(0, 10));
      };
      const TUESDAYS = 'FREQ=WEEKLY;INTERVAL=2;BYDAY=TU';
      const DAY_5 = 'FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=5';

      it.each([
        ['one week later', '2026-12-08', '2026-12-22'],
        ['three weeks later', '2026-12-22', '2027-01-05'],
        ['one week earlier', '2026-11-24', '2026-12-08'],
        ['two weeks later', '2026-12-15', '2026-12-15'],
        ['four weeks later', '2026-12-29', '2026-12-15'],
      ])('every second Tuesday, %s', async (_what, day, after) => {
        expect(
          await edit(['2026-12-01', TUESDAYS, '2026-12-15'], [day])
        ).toEqual([after]);
      });

      it('every second week, on two days: by whole weeks', async () => {
        const series = ['2026-12-01', `${TUESDAYS},TH`, '2026-12-17'];
        // To the Thursday of the same week, and of the next.
        expect(await edit(series, ['2026-12-03'])).toEqual(['2026-12-17']);
        expect(await edit(series, ['2026-12-10'])).toEqual(['2026-12-24']);
      });

      it('every second week, counted from the Sunday it names', async () => {
        const rule = 'FREQ=WEEKLY;INTERVAL=2;WKST=SU;BYDAY=SU,SA';
        // Saturday 5 and Sunday 6 December are in two of its weeks.
        expect(
          await edit(['2026-12-05', rule, '2026-12-19'], ['2026-12-06'])
        ).toEqual(['2026-12-26']);
      });

      it('every second month', async () => {
        const series = ['2026-12-05', DAY_5, '2027-02-05'];
        expect(await edit(series, ['2027-01-05'])).toEqual(['2027-03-05']);
        expect(await edit(series, ['2027-02-05'])).toEqual(['2027-02-05']);
        expect(
          await edit(
            ['2026-12-01', 'FREQ=MONTHLY;INTERVAL=2;BYDAY=1TU', '2027-02-02'],
            ['2027-01-05']
          )
        ).toEqual(['2027-03-02']);
      });

      it('another weekday of the month', async () => {
        const first = 'FREQ=MONTHLY;BYDAY=1TU';
        expect(
          await edit(
            ['2026-12-01', first, '2027-01-05', '2027-09-07'],
            ['2026-12-09', 'FREQ=MONTHLY;BYDAY=2WE']
          )
        ).toEqual(['2027-01-13', '2027-09-08']);
        // 2TU → 2TH, two days later, but five earlier in April 2027.
        expect(
          await edit(
            ['2026-12-08', 'FREQ=MONTHLY;BYDAY=2TU', '2027-04-13'],
            ['2026-12-10', 'FREQ=MONTHLY;BYDAY=2TH'],
            { moveSeries: true }
          )
        ).toEqual(['2027-04-08']);
      });

      it('no longer the last day of the month', async () => {
        const last = ['2026-12-31', 'FREQ=MONTHLY;BYMONTHDAY=-1'];
        expect(
          await edit(
            [...last, '2027-02-28', '2027-04-30'],
            ['2026-12-15', 'FREQ=MONTHLY;BYMONTHDAY=15']
          )
        ).toEqual(['2027-02-15', '2027-04-15']);
        // A month without the day, and a date the rule never named.
        expect(
          await edit(
            [...last, '2027-02-28', '2027-03-30', '2027-04-30'],
            ['2026-12-30', 'FREQ=MONTHLY;BYMONTHDAY=30']
          )
        ).toEqual(['2027-04-30']);
        // The start stays.
        expect(
          await edit(
            [...last, '2027-02-28'],
            ['2026-12-31', 'FREQ=MONTHLY;BYDAY=-1TH']
          )
        ).toEqual(['2027-02-25']);
      });

      it("over a month's end", async () => {
        expect(
          await edit(
            ['2026-11-28', 'FREQ=MONTHLY;BYMONTHDAY=28', '2026-12-28'],
            ['2026-12-02', 'FREQ=MONTHLY;BYMONTHDAY=2']
          )
        ).toEqual(['2027-01-02']);
      });
    });

    it('moves the cancelled dates with a monthly rule sent alone', async () => {
      Object.assign(find(SERIES), {
        rrule: 'FREQ=MONTHLY;BYMONTHDAY=5',
        exdates: ['2026-11-05T05:00:00.000Z'],
      });
      const rrule = 'FREQ=MONTHLY;BYDAY=1MO';
      expect((await patch({ rrule, scope: 'all' }, SERIES)).status).toBe(200);
      expect(rpcCalls()[0][1].p_patch).toEqual({
        rrule,
        exdates: ['2026-11-02T05:00:00.000Z'],
        series_end_at: null,
      });
    });

    it('stores the end of a bounded series when the rule changes', async () => {
      const res = await patch(
        { rrule: 'FREQ=WEEKLY;COUNT=3', scope: 'all' },
        SERIES
      );
      expect(res.status).toBe(200);
      expect(rpcCalls()[0][1].p_patch).toEqual({
        rrule: 'FREQ=WEEKLY;COUNT=3',
        // 5, 12 and 19 October, 09:00–09:30 Dubai.
        series_end_at: '2026-10-19T05:30:00.000Z',
      });
    });

    it('checks a rule sent without times against the stored start', async () => {
      const res = await patch(
        { rrule: 'FREQ=WEEKLY;UNTIL=20200101T000000Z', scope: 'all' },
        SERIES
      );
      expect(res.status).toBe(400);
      expect(rpcCalls()).toEqual([]);
    });

    describe('a rule that does not name the first date', () => {
      const times = (day: string, hour = '05') => ({
        start: `2026-10-${day}T${hour}:00:00Z`,
        end: `2026-10-${day}T${hour}:30:00Z`,
        allDay: false,
        timeZone: 'Asia/Dubai',
        scope: 'all',
      });

      it('is refused when the rule or the first date changes', async () => {
        const rule = await patch(
          { rrule: 'FREQ=WEEKLY;BYDAY=TU', scope: 'all' },
          SERIES
        );
        expect(rule.status).toBe(400);
        expect((await rule.json()).error).toBe(
          'The first date is not one of the repeat days'
        );
        find(SERIES).rrule = 'FREQ=WEEKLY;BYDAY=MO';
        expect((await patch(times('06'), SERIES)).status).toBe(400);
        // Already missed, and moved to another day it misses.
        find(SERIES).rrule = 'FREQ=WEEKLY;BYDAY=TU';
        const rrule = 'FREQ=WEEKLY;BYDAY=FR';
        const other = await patch({ ...times('07'), rrule }, SERIES);
        expect(other.status).toBe(400);
        expect(rpcCalls()).toEqual([]);
      });

      it('leaves the other fields of one already stored editable', async () => {
        find(SERIES).rrule = 'FREQ=WEEKLY;BYDAY=TU';
        expect((await patch({ title: 'x' }, SERIES)).status).toBe(200);
        expect((await patch({ attendees: [U1] }, SERIES)).status).toBe(200);
        // The same date at another time of day.
        expect((await patch(times('05', '07'), SERIES)).status).toBe(200);
        // Both moved so that they agree.
        expect(
          (
            await patch(
              { ...times('06'), rrule: 'FREQ=WEEKLY;BYDAY=TU' },
              SERIES
            )
          ).status
        ).toBe(200);
      });
    });

    it('leaves the exdates and the end alone when the series keeps its times and rule', async () => {
      const res = await patch({ title: 'Daily', scope: 'all' }, SERIES);
      expect(res.status).toBe(200);
      expect(rpcCalls()[0][1].p_patch).toEqual({ title: 'Daily' });
    });

    it('answers 409 when the rpc finds the event changed (stale)', async () => {
      db.rpc!.calendar_update_event = () => ({ error: STALE });
      const res = await patch({ title: 'Late' }, SERIES);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'This event was changed by someone else; reload',
      });
    });

    it('maps the rpc refusals: 42501 → 403, P0002 → 404, 23514 → 400', async () => {
      db.rpc!.calendar_update_event = () => ({ error: { code: '42501' } });
      let res = await patch({ title: 'Blocked' });
      expect(res.status).toBe(403);
      expect((await res.json()).error).toBe(
        'Only the organiser can change this event'
      );

      db.rpc!.calendar_update_event = () => ({
        error: { code: 'P0002', message: 'not_found' },
      });
      expect((await patch({ title: 'Gone' })).status).toBe(404);

      db.rpc!.calendar_update_event = () => ({
        error: { code: '23514', message: 'Only a live staff member…' },
      });
      res = await patch({ attendees: [U2] });
      expect(res.status).toBe(400);
      expect((await res.json()).error).toBe('Only a live staff member…');
    });

    it('refuses someone who is not the organiser before the rpc', async () => {
      mocks.getCurrentAccount.mockResolvedValue(ctx(OTHER));
      const res = await patch({ title: 'Mine now', attendees: [] });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({
        error: 'Only the organiser can change this event',
      });
      expect(rpcCalls()).toEqual([]);
    });

    it('refuses an empty or invalid patch before reading', async () => {
      expect((await patch({})).status).toBe(400);
      expect((await patch({ start: '2026-10-10T05:00:00Z' })).status).toBe(400);
      expect((await patch({ title: 'x' }, 'nope')).status).toBe(400);
      expect(rpcCalls()).toEqual([]);
    });
  });

  describe('PATCH one occurrence of a series', () => {
    beforeEach(() => {
      db.rpc = {
        calendar_split_occurrence: () => ({
          data: { id: 'copy-1', title: 'Standup (moved)', rrule: null },
        }),
      };
    });

    const moveOne = (over: Record<string, unknown> = {}) =>
      patch(
        {
          title: 'Standup (moved)',
          scope: 'this',
          occurrenceStart: OCC,
          ...over,
        },
        SERIES
      );

    it('splits the occurrence off in one rpc and returns the copy', async () => {
      const res = await moveOne();
      expect(res.status).toBe(200);
      expect((await res.json()).event).toEqual({
        id: 'copy-1',
        title: 'Standup (moved)',
        rrule: null,
      });
      expect(rpcCalls()).toEqual([
        [
          'calendar_split_occurrence',
          {
            p_event: SERIES,
            p_expected: T1,
            p_occurrence_start: OCC,
            // The occurrence's own times, not the series' first.
            p_copy: {
              start_at: OCC,
              end_at: '2026-10-12T05:30:00.000Z',
              title: 'Standup (moved)',
            },
            p_attendees: null,
          },
        ],
      ]);
      // No copy or exdate written outside the rpc.
      expect(events()).toHaveLength(2);
      expect(find(SERIES).exdates).toEqual([EXCLUDED]);
    });

    it('takes new times and attendees for the copy when sent', async () => {
      const res = await moveOne({
        start: '2026-10-13T10:00:00Z',
        end: '2026-10-13T11:00:00Z',
        allDay: false,
        timeZone: 'Asia/Dubai',
        attendees: [U2],
      });
      expect(res.status).toBe(200);
      const args = rpcCalls()[0][1];
      expect(args.p_copy).toEqual({
        start_at: '2026-10-13T10:00:00.000Z',
        end_at: '2026-10-13T11:00:00.000Z',
        all_day: false,
        time_zone: 'Asia/Dubai',
        title: 'Standup (moved)',
      });
      // The exdate is the occurrence's original start, not the new one.
      expect(args.p_occurrence_start).toBe(OCC);
      expect(args.p_attendees).toEqual([U2]);
    });

    it('refuses a new invitee the organiser may not see', async () => {
      db.visible = [ME];
      const added = '55555555-5555-4555-8555-555555555555';
      expect((await moveOne({ attendees: [U1, added] })).status).toBe(400);
      expect(rpcCalls()).toEqual([]);
      expect((await moveOne({ attendees: [U1] })).status).toBe(200);
    });

    it('refuses a start that is not one of the series', async () => {
      const res = await moveOne({ occurrenceStart: '2026-10-13T05:00:00Z' });
      expect(res.status).toBe(400);
      expect(rpcCalls()).toEqual([]);
    });

    it('answers 409 for an occurrence already moved or removed', async () => {
      const res = await moveOne({ occurrenceStart: EXCLUDED });
      expect(res.status).toBe(409);
      expect(rpcCalls()).toEqual([]);
    });

    it('answers 409 when the rpc finds the series changed (stale)', async () => {
      db.rpc!.calendar_split_occurrence = () => ({ error: STALE });
      expect((await moveOne()).status).toBe(409);
    });

    it('answers 400 when the rpc refuses an attendee', async () => {
      db.rpc!.calendar_split_occurrence = () => ({
        error: { code: '23514', message: 'Only a live staff member…' },
      });
      expect((await moveOne({ attendees: [U2] })).status).toBe(400);
    });

    it('refuses someone who is not the organiser before the rpc', async () => {
      mocks.getCurrentAccount.mockResolvedValue(ctx(OTHER));
      expect((await moveOne()).status).toBe(403);
      expect(rpcCalls()).toEqual([]);
    });

    it('refuses a repeat rule on a single occurrence', async () => {
      expect((await moveOne({ rrule: 'FREQ=DAILY' })).status).toBe(400);
      expect(rpcCalls()).toEqual([]);
    });
  });

  describe('DELETE', () => {
    beforeEach(() => {
      db.rpc = { calendar_cancel_occurrence: () => ({ data: null }) };
    });

    it('deletes a one-off event that still has the expected stamp', async () => {
      const res = await del();
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ ok: true });
      expect(events().map((r) => r.id)).toEqual([SERIES]);
    });

    it('deletes a whole series with scope all', async () => {
      expect((await del(SERIES, 'scope=all')).status).toBe(200);
      expect(events().map((r) => r.id)).toEqual([ONE]);
    });

    it('requires expectedUpdatedAt', async () => {
      expect((await del(ONE, '', null)).status).toBe(400);
      expect((await del(ONE, '', 'soon')).status).toBe(400);
      expect(events()).toHaveLength(2);
    });

    it('answers 409, deleting nothing, when the event changed since it was read', async () => {
      const res = await del(ONE, '', T2);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        error: 'This event was changed by someone else; reload',
      });
      expect(events()).toHaveLength(2);
    });

    it('cancels one occurrence with scope this, in one rpc', async () => {
      const res = await del(
        SERIES,
        `scope=this&occurrenceStart=${encodeURIComponent('2026-10-12T09:00:00+04:00')}`
      );
      expect(res.status).toBe(200);
      expect(rpcCalls()).toEqual([
        [
          'calendar_cancel_occurrence',
          { p_event: SERIES, p_expected: T1, p_occurrence_start: OCC },
        ],
      ]);
      // Already excluded: nothing to do.
      const again = await del(SERIES, `scope=this&occurrenceStart=${EXCLUDED}`);
      expect(again.status).toBe(200);
      expect(rpcCalls()).toHaveLength(1);
    });

    it('answers 409 when the rpc finds the series changed (stale)', async () => {
      db.rpc!.calendar_cancel_occurrence = () => ({ error: STALE });
      const res = await del(SERIES, `scope=this&occurrenceStart=${OCC}`);
      expect(res.status).toBe(409);
    });

    it('refuses a start that is not one of the series, or none at all', async () => {
      expect(
        (await del(SERIES, 'scope=this&occurrenceStart=2026-10-13T05:00:00Z'))
          .status
      ).toBe(400);
      expect((await del(SERIES, 'scope=this')).status).toBe(400);
      expect(rpcCalls()).toEqual([]);
    });

    it('refuses someone who is not the organiser', async () => {
      db.rls = creatorOnly(OTHER);
      mocks.getCurrentAccount.mockResolvedValue(ctx(OTHER));
      expect((await del()).status).toBe(403);
      expect(
        (await del(SERIES, `scope=this&occurrenceStart=${OCC}`)).status
      ).toBe(403);
      expect(events()).toHaveLength(2);
      expect(rpcCalls()).toEqual([]);
    });

    it("lets an admin delete a leaver's event, or cancel one of its dates", async () => {
      mocks.getCurrentAccount.mockResolvedValue(ctx(OTHER, 'admin'));
      db.rpc!.calendar_event_can_remove = () => ({ data: true });
      expect(
        (await del(SERIES, `scope=this&occurrenceStart=${OCC}`)).status
      ).toBe(200);
      expect(rpcCalls().map((c) => c[0])).toEqual([
        'calendar_event_can_remove',
        'calendar_cancel_occurrence',
      ]);
      expect((await del()).status).toBe(200);
      expect(events().map((r) => r.id)).toEqual([SERIES]);
      // Editing stays the creator's.
      expect((await patch({ title: 'x' }, SERIES)).status).toBe(403);
    });

    it('refuses an admin when the database says no, or cannot say', async () => {
      mocks.getCurrentAccount.mockResolvedValue(ctx(OTHER, 'admin'));
      for (const answer of [{ data: false }, { error: { code: 'PGRST202' } }]) {
        db.rpc!.calendar_event_can_remove = () => answer;
        expect((await del()).status).toBe(403);
        expect(
          (await del(SERIES, `scope=this&occurrenceStart=${OCC}`)).status
        ).toBe(403);
      }
      expect(events()).toHaveLength(2);
      expect(rpcCalls().map((c) => c[0])).not.toContain(
        'calendar_cancel_occurrence'
      );
    });

    it('answers 403 when the policy refuses the delete (0 rows)', async () => {
      db.rls = { 'calendar_events:delete': () => false };
      const res = await del();
      expect(res.status).toBe(403);
      expect(events()).toHaveLength(2);
    });
  });
});
