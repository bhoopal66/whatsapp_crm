// A small CallMatrix for the tests of the view and of the screen.

import {
  EMPTY_FIGURES,
  type CallMatrix,
  type CallMatrixFigures,
} from './call-matrix';

export const TEAM_A = '00000000-0000-4000-8000-00000000000a';
export const TEAM_B = '00000000-0000-4000-8000-00000000000b';

const fig = (f: Partial<CallMatrixFigures>) => ({ ...EMPTY_FIGURES, ...f });
const person = (
  n: number,
  name: string,
  extension: string | null,
  teamId: string | null,
  figures: Partial<CallMatrixFigures> = {},
  previous: Partial<CallMatrixFigures> = {}
) => ({
  userId: `00000000-0000-4000-8000-00000000010${n}`,
  name,
  extension,
  teamId,
  left: false,
  figures: fig(figures),
  previous: fig(previous),
});
const cell = (
  p: number,
  h: number,
  made: number,
  connected: number,
  talkSeconds: number,
  inbound = 0,
  missed = 0
) => ({
  p,
  d: 0,
  h,
  made,
  connected,
  inbound,
  answered: inbound - missed,
  missed,
  talkSeconds,
});

export const CALL_MATRIX_FIXTURE: CallMatrix = {
  scope: 'workspace',
  range: {
    view: 'day',
    from: '2026-11-22T20:00:00.000Z',
    to: '2026-11-23T20:00:00.000Z',
    timeZone: 'Asia/Dubai',
    days: ['2026-11-23'],
    bucket: 'hour',
    today: '2026-11-23',
    running: true,
    previousFrom: '2026-11-21T20:00:00.000Z',
    previousTo: '2026-11-22T10:00:00.000Z',
  },
  teams: [
    { id: TEAM_A, name: 'Alpha', leaderUserId: null, leaderName: 'Lina' },
    { id: TEAM_B, name: 'Beta', leaderUserId: null, leaderName: null },
  ],
  people: [
    person(
      1,
      'Ahmed',
      '101',
      TEAM_A,
      {
        made: 22,
        connected: 15,
        inbound: 3,
        answered: 2,
        missed: 1,
        talkSeconds: 1500,
        talkCalls: 20,
        firstAt: '2026-11-23T03:30:00.000Z',
        lastAt: '2026-11-23T06:40:00.000Z',
      },
      { made: 20, connected: 10, talkSeconds: 900, talkCalls: 10 }
    ),
    person(2, 'Bilal', '102', TEAM_A),
    person(3, 'Cara', '103', TEAM_B, {
      made: 9,
      connected: 3,
      talkSeconds: 300,
      talkCalls: 4,
      firstAt: '2026-11-23T05:00:00.000Z',
      lastAt: '2026-11-23T05:10:00.000Z',
    }),
    person(4, 'Dan', null, null),
  ],
  unassigned: { figures: fig({ inbound: 2, missed: 2 }), previous: fig({}) },
  cells: [
    cell(0, 9, 12, 9, 1450, 3, 1),
    cell(0, 10, 10, 6, 50),
    cell(2, 9, 8, 3, 300),
    cell(2, 7, 1, 0, 0),
    cell(-1, 11, 0, 0, 0, 2, 2),
  ],
};
