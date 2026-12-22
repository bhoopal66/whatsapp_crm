import { describe, expect, it } from 'vitest';

import type { TeamActivityReport } from '@/lib/team-activity/report';

import { nextHealth } from './channel-health';
import {
  NO_ANSWER,
  checkLines,
  checkUrl,
  fixAfterCheck,
  fixFor,
  isStopped,
  jobsOf,
  limitHolds,
  limitLevel,
  numberPhone,
  numberState,
  otherAppOf,
  problemsOf,
  readCheck,
  splitNumbers,
  standsStill,
  statusSince,
  summaryOf,
  supportMessage,
  takesOver,
  todayOf,
  todayTotals,
  usualNumber,
  type JobRow,
  type NumberCheck,
  type NumberRow,
} from './number-overview';

const LINKED_AT = '2026-12-12T05:14:00Z';
const CHANGED_AT = '2026-12-18T10:05:00Z';
const SAVED_AT = '2026-12-20T09:00:00Z';

function row(over: Partial<NumberRow> = {}): NumberRow {
  return {
    id: 'a',
    provider: 'openwa',
    label: 'Sales',
    phone_number_id: 'sess-a',
    waba_id: '971500000101',
    note: null,
    is_primary: false,
    status: 'connected',
    registered_at: LINKED_AT,
    connected_at: LINKED_AT,
    updated_at: SAVED_AT,
    status_changed_at: CHANGED_AT,
    member_ids: [],
    team_ids: [],
    team_member_ids: [],
    conversation_count: 3,
    ...over,
  };
}

type Figures = TeamActivityReport['numbers'][number];

function report(
  numbers: Array<Partial<Figures> & { channelId: string }>,
  limits: Partial<TeamActivityReport['limits']> = {}
): TeamActivityReport {
  return {
    numbers: numbers.map((n) => ({
      messagesSent: 0,
      received: 0,
      failed: 0,
      numberTodayStarted: 0,
      effectiveDailyLimit: 100,
      warmingUp: false,
      ...n,
    })),
    limits: { blockOverLimit: true, enforceDailyNumber: true, ...limits },
  } as unknown as TeamActivityReport;
}

describe('readCheck', () => {
  // One look of the screen and the five-minute check must not disagree on
  // what a gateway's word means: a word that changes nothing there is "on
  // its way up" here, never "not linked".
  it.each([
    ...[
      'created',
      'initializing',
      'qr_ready',
      'authenticating',
      'ready',
      'disconnected',
      'action_required',
      'failed',
      'something new',
    ].map((word) => ['openwa', word] as const),
    ...['AUTH', 'QR', 'LAUNCH', 'INIT', 'NOT_INIT', 'ERROR', 'SLEEP'].map(
      (word) => ['whapi', word] as const
    ),
  ])('reads %s "%s" as the five-minute check does', (provider, word) => {
    const body =
      provider === 'openwa'
        ? { status: word }
        : { connected: word === 'AUTH', channel: { status: word } };
    const check = readCheck(provider, body);
    const probe = { ok: true, status: word } as const;
    const up = nextHealth('disconnected', probe, provider).status;
    const down = nextHealth('connected', probe, provider).status;
    if (up === 'connected') expect(check.linked).toBe(true);
    else if (down === 'disconnected') expect(check.linked).toBe(false);
    else expect(check).toMatchObject({ linked: null, reconnecting: true });
  });

  it('takes a failed read as no answer, not as logged out', () => {
    expect(readCheck('openwa', { error: 'OpenWA is not reachable' })).toEqual({
      linked: null,
      message: 'OpenWA is not reachable',
    });
    expect(
      readCheck('whapi', {
        connected: false,
        reason: 'whapi_api_error',
        message: 'Could not reach Whapi: timeout',
      })
    ).toMatchObject({
      linked: null,
      message: 'Could not reach Whapi: timeout',
    });
    expect(
      readCheck('meta', { connected: true, problem: 'unreachable' })
    ).toEqual({ linked: null });
    for (const p of ['openwa', 'whapi', 'meta'] as const) {
      expect(readCheck(p, null).linked).toBeNull();
    }
  });

  it('says what a refusal asks for', () => {
    expect(
      readCheck('whapi', { connected: false, needs_reset: true })
    ).toMatchObject({ linked: false, problem: 'token' });
    expect(
      readCheck('whapi', { connected: false, problem: 'billing' })
    ).toMatchObject({ linked: false, problem: 'billing' });
    expect(
      readCheck('meta', { connected: true, problem: 'token' })
    ).toMatchObject({ linked: false, problem: 'token' });
  });

  it('keeps what the screens show of a live answer', () => {
    expect(
      readCheck('whapi', {
        connected: true,
        message: 'Connected and authorised.',
        channel: {
          status: 'AUTH',
          phone: '971500000102',
          display_name: 'Desk',
        },
        webhook: { hooks: [{ url: 'https://crm.test/hook', ours: true }] },
      })
    ).toMatchObject({
      linked: true,
      phone: '971500000102',
      profileName: 'Desk',
      deliveredTo: [{ url: 'https://crm.test/hook', ours: true }],
    });
    expect(
      readCheck('meta', {
        connected: true,
        subscribed: false,
        display_phone_number: '+971 50 000 0103',
        verified_name: 'Example Trading',
        quality_rating: 'GREEN',
      })
    ).toMatchObject({
      linked: true,
      subscribed: false,
      phone: '+971 50 000 0103',
      quality: 'GREEN',
    });
  });
});

/** What the page reads of a Whapi channel in this state. */
const whapiSays = (status: string, reason?: string) =>
  readCheck('whapi', { connected: false, channel: { status, reason } });

describe('checkUrl', () => {
  it('asks each provider at its own route', () => {
    expect(checkUrl(row({ id: 'x y' }))).toBe(
      '/api/whatsapp/config/openwa/x%20y/status'
    );
    expect(checkUrl(row({ provider: 'whapi' }))).toBe(
      '/api/whatsapp/config?config_id=a'
    );
    expect(checkUrl(row({ provider: 'meta' }))).toBe(
      '/api/whatsapp/config/meta'
    );
  });
});

describe('numberState', () => {
  const whapi = (over: Partial<NumberRow> = {}) =>
    row({ provider: 'whapi', ...over });
  const meta = row({ provider: 'meta', waba_id: '1234', status: 'connected' });

  it('goes by the stored status until the gateway answers', () => {
    expect(numberState(row(), undefined)).toBe('working');
    expect(numberState(row({ status: 'disconnected' }), undefined)).toBe(
      'not_linked'
    );
    // No answer that says either way: the same.
    expect(numberState(row(), { linked: null })).toBe('working');
    expect(numberState(row({ status: 'disconnected' }), { linked: null })).toBe(
      'not_linked'
    );
  });

  it('goes by the gateway once it answered', () => {
    expect(numberState(row(), { linked: false })).toBe('not_linked');
    expect(numberState(row({ status: 'disconnected' }), { linked: true })).toBe(
      'working'
    );
  });

  it('never calls the official number down on its stored status alone', () => {
    expect(numberState({ ...meta, status: 'disconnected' }, undefined)).toBe(
      'checking'
    );
    expect(numberState(meta, { linked: null })).toBe('unknown');
    expect(numberState(meta, { linked: true, subscribed: true })).toBe(
      'working'
    );
  });

  it('calls a phone that never linked so, and only a phone', () => {
    const never = { status: 'disconnected', connected_at: null };
    expect(numberState(row(never), undefined)).toBe('never_linked');
    expect(numberState(whapi(never), { linked: false })).toBe('never_linked');
  });

  it('shows a gateway starting up, unless the number was down before', () => {
    const starting = { linked: null, reconnecting: true };
    expect(numberState(row(), starting)).toBe('reconnecting');
    expect(numberState(row({ status: 'disconnected' }), starting)).toBe(
      'not_linked'
    );
  });

  it('tells a channel Whapi cannot start from a phone to link again', () => {
    const down = whapi({ status: 'disconnected' });
    for (const word of ['ERROR', 'LAUNCH', 'INIT', 'STOP']) {
      expect(numberState(down, whapiSays(word))).toBe('stuck');
    }
    // Whapi has, or will have, a code to scan.
    for (const word of ['QR', 'NOT_INIT']) {
      expect(numberState(down, whapiSays(word))).toBe('not_linked');
    }
    // It worked until now: every restart passes through LAUNCH.
    expect(numberState(whapi(), whapiSays('LAUNCH'))).toBe('reconnecting');
    expect(numberState(whapi(), whapiSays('ERROR'))).toBe('stuck');
    // Whapi gave no state at all: no code to scan either.
    const silent = readCheck('whapi', {
      connected: false,
      reason: 'whapi_api_error',
      message: 'timeout',
    });
    expect(numberState(down, silent)).toBe('stuck');
    expect(numberState(whapi(), silent)).toBe('working');
    // Not asked yet, or not by us; and a phone that never linked.
    expect(numberState(down, undefined)).toBe('not_linked');
    expect(numberState(down, NO_ANSWER)).toBe('not_linked');
    expect(
      numberState({ ...down, connected_at: null }, whapiSays('ERROR'))
    ).toBe('never_linked');
  });

  it('calls a number that WhatsApp blocked so, whatever is stored about it', () => {
    const blocked = readCheck('whapi', {
      connected: false,
      problem: 'banned',
      // Whapi goes on trying to start the channel of a blocked number.
      channel: { status: 'LAUNCH' },
    });
    expect(blocked).toMatchObject({ linked: false, problem: 'banned' });
    expect(numberState(whapi({ status: 'disconnected' }), blocked)).toBe(
      'banned'
    );
    expect(numberState(whapi(), blocked)).toBe('banned');
    expect(
      numberState(
        whapi({ status: 'disconnected', connected_at: null }),
        blocked
      )
    ).toBe('banned');
  });

  it('tells apart what a refusal asks for', () => {
    expect(numberState(whapi(), { linked: false, problem: 'token' })).toBe(
      'token_lost'
    );
    expect(numberState(whapi(), { linked: false, problem: 'billing' })).toBe(
      'unpaid'
    );
    expect(numberState(meta, { linked: false, problem: 'token' })).toBe(
      'token_lost'
    );
  });

  it('sees a number that sends and receives nothing', () => {
    expect(numberState(whapi({ registered_at: null }), { linked: true })).toBe(
      'not_receiving'
    );
    const elsewhere = [{ url: 'https://bin.test/x', ours: false }];
    expect(numberState(whapi(), { linked: true, deliveredTo: elsewhere })).toBe(
      'not_receiving'
    );
    // An empty list may be a read that failed.
    expect(numberState(whapi(), { linked: true, deliveredTo: [] })).toBe(
      'working'
    );
    expect(numberState(meta, { linked: true, subscribed: false })).toBe(
      'not_receiving'
    );
    // Not linked comes first: linking it is the first thing to do.
    expect(numberState(whapi({ registered_at: null }), { linked: false })).toBe(
      'not_linked'
    );
  });
});

describe('statusSince', () => {
  it('is the time the status changed', () => {
    expect(statusSince(row(), { linked: true })).toBe(CHANGED_AT);
    expect(statusSince(row({ status: 'disconnected' }), undefined)).toBe(
      CHANGED_AT
    );
  });

  // The order 464's trigger takes them in on the first save of an old row.
  it('falls back on the best time known before 464', () => {
    const old = { status_changed_at: null };
    expect(statusSince(row(old), undefined)).toBe(LINKED_AT);
    expect(statusSince(row({ ...old, connected_at: null }), undefined)).toBe(
      SAVED_AT
    );
    expect(
      statusSince(row({ ...old, status: 'disconnected' }), undefined)
    ).toBe(SAVED_AT);
  });

  it('says nothing when the gateway just answered something else', () => {
    expect(statusSince(row(), { linked: false })).toBeNull();
    expect(
      statusSince(row({ status: 'disconnected' }), { linked: true })
    ).toBeNull();
    expect(statusSince(row({ provider: 'meta' }), { linked: true })).toBeNull();
  });
});

describe('fixFor', () => {
  it('names the one thing to do', () => {
    expect(fixFor({ provider: 'openwa' }, 'not_linked')).toBe('scan');
    expect(fixFor({ provider: 'openwa' }, 'never_linked')).toBe('scan');
    expect(fixFor({ provider: 'whapi' }, 'not_linked')).toBe('whapi');
    expect(fixFor({ provider: 'whapi' }, 'unpaid')).toBe('renew');
    expect(fixFor({ provider: 'whapi' }, 'token_lost')).toBe('settings');
    expect(fixFor({ provider: 'whapi' }, 'not_receiving')).toBe('settings');
    expect(fixFor({ provider: 'whapi' }, 'stuck')).toBe('support');
    expect(fixFor({ provider: 'whapi' }, 'banned')).toBe('appeal');
    expect(fixFor({ provider: 'meta' }, 'token_lost')).toBe('settings');
    expect(fixFor({ provider: 'openwa' }, 'working')).toBeNull();
    expect(fixFor({ provider: 'openwa' }, 'reconnecting')).toBeNull();
  });
});

describe('fixAfterCheck', () => {
  const down = row({ provider: 'whapi', status: 'disconnected' });

  it('follows what Whapi says about a number that is not linked', () => {
    expect(fixAfterCheck(down, whapiSays('QR'))).toBe('whapi');
    expect(fixAfterCheck(down, whapiSays('ERROR'))).toBe('support');
    expect(
      fixAfterCheck(down, readCheck('whapi', { problem: 'billing' }))
    ).toBe('renew');
    expect(fixAfterCheck(down, readCheck('whapi', { problem: 'banned' }))).toBe(
      'appeal'
    );
  });

  it('leaves the steps on screen while the channel starts, or gives no answer', () => {
    expect(fixAfterCheck(down, whapiSays('LAUNCH'))).toBeNull();
    expect(
      fixAfterCheck(down, readCheck('whapi', { reason: 'whapi_api_error' }))
    ).toBeNull();
    expect(fixAfterCheck(down, NO_ANSWER)).toBeNull();
  });
});

describe('supportMessage', () => {
  const channel = { phone_number_id: 'NIGHTW-JJC9J' };

  it('has what their support asks for: the channel, its state, since when', () => {
    expect(
      supportMessage(channel, whapiSays('ERROR', 'bad proxy'), CHANGED_AT)
    ).toBe(
      'Hello, my channel NIGHTW-JJC9J does not start. Its status is ERROR (bad proxy). ' +
        'It has been down since 18 Dec 2026, 10:05 UTC. Please restart it and check its proxy. ' +
        'Do I have to scan the QR code again after that?'
    );
  });

  it('says that WhatsApp opens on the phone of one they call blocked', () => {
    expect(
      supportMessage(
        channel,
        readCheck('whapi', { problem: 'banned' }),
        CHANGED_AT
      )
    ).toBe(
      'Hello, my channel NIGHTW-JJC9J does not start. ' +
        'You report it as banned, but WhatsApp opens as usual on its phone. ' +
        'It has been down since 18 Dec 2026, 10:05 UTC. Please restart it and check its proxy. ' +
        'Do I have to scan the QR code again after that?'
    );
  });

  it('leaves out what is not known', () => {
    expect(supportMessage(channel, undefined, null)).toBe(
      'Hello, my channel NIGHTW-JJC9J does not start. Please restart it and check its proxy. ' +
        'Do I have to scan the QR code again after that?'
    );
  });
});

describe('checkLines', () => {
  const OURS = { url: 'https://crm.example/api/hook?s=1', ours: true };
  const OTHER = { url: 'https://other.example/hook?key=2', ours: false };
  const lines = (r: NumberRow, check?: NumberCheck) =>
    checkLines(r, check).map((l) => `${l.about} ${l.result}`);

  it('looks no further than a link that is down or not known', () => {
    const phone = row({ provider: 'whapi' });
    expect(lines(row({ status: 'disconnected' }))).toEqual(['linked bad']);
    expect(lines(phone, { linked: false, problem: 'billing' })).toEqual([
      'linked bad',
    ]);
    expect(lines(row(), { linked: null, reconnecting: true })).toEqual([
      'linked open',
    ]);
    expect(lines(row({ provider: 'meta' }))).toEqual(['linked open']);
  });

  it('says of a linked number whether messages arrive, and where else', () => {
    const phone = row({ provider: 'whapi' });
    expect(lines(row(), { linked: true })).toEqual(['linked good']);
    expect(lines(phone, { linked: true, deliveredTo: [OURS] })).toEqual([
      'linked good',
      'receives good',
      'other_app good',
    ]);
    expect(lines(phone, { linked: true, deliveredTo: [OURS, OTHER] })).toEqual([
      'linked good',
      'receives good',
      'other_app warn',
    ]);
    expect(lines(row({ provider: 'whapi', registered_at: null }))).toEqual([
      'linked good',
      'receives bad',
    ]);
  });

  it('gives the official number a line for the rating of Meta', () => {
    const official = row({ provider: 'meta' });
    const rated = (quality: string | null) =>
      lines(official, { linked: true, quality }).at(-1);
    expect(rated('GREEN')).toBe('quality good');
    expect(rated('YELLOW')).toBe('quality warn');
    expect(rated('RED')).toBe('quality warn');
    expect(rated(null)).toBe('quality open');
  });

  it('names the other app by its host, never with its secret', () => {
    expect(otherAppOf({ linked: true, deliveredTo: [OURS, OTHER] })).toBe(
      'other.example'
    );
    expect(otherAppOf({ linked: true, deliveredTo: [OURS] })).toBeNull();
    expect(otherAppOf(undefined)).toBeNull();
  });
});

describe('jobsOf', () => {
  const routes: JobRow[] = [
    { surface: 'api', config_id: null, effective_config_id: 'a' },
    { surface: 'broadcast', config_id: 'm', effective_config_id: 'm' },
    { surface: 'inbox', config_id: null, effective_config_id: 'a' },
    { surface: 'not a job', config_id: 'a', effective_config_id: 'a' },
  ];
  it('lists the jobs that end at the number, in screen order', () => {
    expect(jobsOf('a', routes)).toEqual(['inbox', 'api']);
    expect(jobsOf('m', routes)).toEqual(['broadcast']);
    expect(jobsOf('b', routes)).toEqual([]);
  });
  it('gives the shared work to every phone that takes part, and to no other', () => {
    const withAi: JobRow[] = [
      ...routes,
      { surface: 'ai_reply', config_id: null, effective_config_id: 'a' },
    ];
    const shared = ['a', 'b'];
    // The AI answers from one number, or on every one.
    expect(jobsOf('b', withAi, shared, ['b'])).toEqual([
      'inbox',
      'api',
      'ai_reply',
    ]);
    expect(jobsOf('a', withAi, shared, ['b'])).toEqual(['inbox', 'api']);
    expect(jobsOf('a', withAi, shared)).toEqual(['inbox', 'api', 'ai_reply']);
    expect(jobsOf('b', withAi, shared)).toEqual(['inbox', 'api']);
    expect(jobsOf('m', withAi, shared)).toEqual(['broadcast']);
    expect(jobsOf('hr', withAi, shared)).toEqual([]);
  });
});

describe('takesOver', () => {
  const down = row({ id: 'a', status: 'disconnected', is_primary: true });
  const spare = row({ id: 'b', label: 'Support' });
  it('is a company number that works, by both answers', () => {
    expect(takesOver(down, [down, spare], {})?.id).toBe('b');
    expect(takesOver(down, [down, spare], { b: { linked: false } })).toBeNull();
    expect(
      takesOver(down, [down, { ...spare, is_personal: true }], {})
    ).toBeNull();
  });
  it('never stands in for the official number', () => {
    const meta = row({ id: 'm', provider: 'meta' });
    expect(takesOver(meta, [meta, spare], { m: { linked: false } })).toBeNull();
  });
  it('counts a number its gateway just called logged out', () => {
    const a = row({ id: 'a' });
    expect(takesOver(a, [a, spare], { a: { linked: false } })?.id).toBe('b');
  });
  it('is nobody for the number the AI answers from', () => {
    expect(takesOver(down, [down, spare], {}, 'broadcast')?.id).toBe('b');
    expect(takesOver(down, [down, spare], {}, 'ai_reply')).toBeNull();
  });
});

describe('usualNumber', () => {
  const meta = row({ id: 'm', provider: 'meta' });
  const phone = row({ id: 'w', provider: 'whapi' });
  const routes: JobRow[] = [
    { surface: 'broadcast', config_id: 'm', effective_config_id: 'm' },
    { surface: 'inbox', config_id: null, effective_config_id: 'w' },
  ];
  it('is the one marked as the default', () => {
    expect(usualNumber([meta, { ...phone, is_primary: true }], [])?.id).toBe(
      'w'
    );
  });
  it('is the one the server falls back on when none is marked', () => {
    expect(usualNumber([meta, phone], routes)?.id).toBe('w');
  });
  it('is the first when every job has its own, and none without numbers', () => {
    expect(usualNumber([meta, phone], [routes[0]])?.id).toBe('m');
    expect(usualNumber([], routes)).toBeNull();
  });
});

describe('today', () => {
  const r = report([
    {
      channelId: 'a',
      received: 12,
      messagesSent: 9,
      failed: 1,
      numberTodayStarted: 4,
    },
    { channelId: 'b', received: 3, messagesSent: 2, numberTodayStarted: 1 },
    { channelId: 'gone', received: 50, messagesSent: 50 },
  ]);
  it('reads one number and adds up the ones on screen', () => {
    expect(todayOf(r, 'a')).toEqual({
      received: 12,
      sent: 9,
      failed: 1,
      newChats: 4,
      limit: 100,
      warmingUp: false,
    });
    expect(todayOf(r, 'x')).toBeNull();
    expect(todayOf(null, 'a')).toBeNull();
    expect(todayTotals(r, [{ id: 'a' }, { id: 'b' }, { id: 'x' }])).toEqual({
      received: 15,
      sent: 11,
      failed: 1,
      newChats: 5,
    });
    expect(todayTotals(null, [{ id: 'a' }])).toBeNull();
  });
  it('marks a number close to its limit and at it', () => {
    expect(limitLevel({ newChats: 79, limit: 100 })).toBe('fine');
    expect(limitLevel({ newChats: 80, limit: 100 })).toBe('near');
    expect(limitLevel({ newChats: 100, limit: 100 })).toBe('reached');
    expect(limitLevel({ newChats: 500, limit: null })).toBe('fine');
  });
  it('knows whether staff are stopped at the limit', () => {
    expect(limitHolds(r)).toBe(true);
    expect(limitHolds(report([], { blockOverLimit: false }))).toBe(false);
    expect(limitHolds(report([], { enforceDailyNumber: false }))).toBe(false);
    expect(limitHolds(null)).toBe(false);
  });
});

describe('problemsOf', () => {
  const list = (
    numbers: NumberRow[],
    checks: Record<string, NumberCheck | undefined> = {},
    r: TeamActivityReport | null = null,
    shared: string[] | null = null
  ) => problemsOf({ numbers, checks, report: r, shared });

  it('is empty when every number works', () => {
    expect(list([row(), row({ id: 'b' })])).toEqual([]);
  });

  it('says since when, what to do and who takes over', () => {
    const [p] = list([row({ status: 'disconnected' }), row({ id: 'b' })]);
    expect(p).toMatchObject({
      kind: 'not_linked',
      stopped: true,
      since: CHANGED_AT,
      fix: 'scan',
    });
    expect(p.standIn?.id).toBe('b');
    expect(p.shares).toBe(false);
  });

  it('knows a phone whose new chats the others take over', () => {
    const numbers = ['a', 'b', 'hr'].map((id) =>
      row({ id, status: id === 'b' ? 'connected' : 'disconnected' })
    );
    const found = list(numbers, {}, null, ['a', 'b']);
    expect(found.map((p) => [p.number.id, p.shares])).toEqual([
      ['a', true],
      ['hr', false],
    ]);
  });

  it('sends a channel that does not start to Whapi, with the time it went down', () => {
    const [p] = list(
      [
        row({ provider: 'whapi', status: 'disconnected' }),
        row({ id: 'b', provider: 'whapi' }),
      ],
      { a: whapiSays('ERROR') }
    );
    expect(p).toMatchObject({
      kind: 'stuck',
      stopped: true,
      since: CHANGED_AT,
      fix: 'support',
    });
    expect(standsStill(p)).toBe(true);
    expect(p.standIn?.id).toBe('b');
  });

  it('sends one that WhatsApp blocked to its phone, with the time it went down', () => {
    const [p] = list(
      [
        row({ provider: 'whapi', status: 'disconnected' }),
        row({ id: 'b', provider: 'whapi' }),
      ],
      { a: readCheck('whapi', { problem: 'banned' }) }
    );
    expect(p).toMatchObject({
      kind: 'banned',
      stopped: true,
      since: CHANGED_AT,
      fix: 'appeal',
    });
    expect(standsStill(p)).toBe(true);
    expect(p.standIn?.id).toBe('b');
  });

  it('puts stopped numbers first, the default one before the others', () => {
    const near = report([
      { channelId: 'near', numberTodayStarted: 85 },
      { channelId: 'full', numberTodayStarted: 100 },
    ]);
    const kinds = list(
      [
        row({ id: 'near' }),
        row({ id: 'full' }),
        row({ id: 'down', status: 'disconnected' }),
        row({ id: 'main', status: 'disconnected', is_primary: true }),
      ],
      {},
      near
    ).map((p) => [p.number.id, p.kind]);
    expect(kinds).toEqual([
      ['main', 'not_linked'],
      ['down', 'not_linked'],
      ['full', 'limit_reached'],
      ['near', 'limit_near'],
    ]);
  });

  it('names one problem per number, the one to solve first', () => {
    const found = list(
      [row({ provider: 'whapi', status: 'disconnected' })],
      {
        a: {
          linked: false,
          deliveredTo: [
            { url: 'https://crm.test/hook', ours: true },
            { url: 'https://bin.test/abc?key=1', ours: false },
          ],
        },
      },
      report([{ channelId: 'a', numberTodayStarted: 100 }])
    );
    expect(found.map((p) => p.kind)).toEqual(['not_linked']);
  });

  it('names the other app without its path', () => {
    const [p] = list([row({ provider: 'whapi' })], {
      a: {
        linked: true,
        deliveredTo: [
          { url: 'https://crm.test/hook', ours: true },
          { url: 'https://bin.test/abc?key=1', ours: false },
        ],
      },
    });
    expect(p).toMatchObject({
      kind: 'other_app',
      stopped: false,
      fix: null,
      address: 'bin.test',
    });
  });

  it('a number that sends does its own work, so nothing stands in', () => {
    const [p] = list([
      row({ provider: 'whapi', registered_at: null }),
      row({ id: 'b' }),
    ]);
    expect(p).toMatchObject({ kind: 'not_receiving', standIn: null });
  });

  it('warns of a low rating by Meta', () => {
    const [p] = list([row({ provider: 'meta' })], {
      a: { linked: true, subscribed: true, quality: 'RED' },
    });
    expect(p).toMatchObject({ kind: 'quality_low', stopped: false });
  });
});

describe('standsStill', () => {
  const still = (over: Partial<NumberRow>) =>
    problemsOf({
      numbers: [row(over)],
      checks: {},
      report: report([{ channelId: 'a', numberTodayStarted: 100 }]),
      shared: null,
    }).map(standsStill);

  it('is a number its own chats wait on', () => {
    expect(still({ status: 'disconnected' })).toEqual([true]);
  });

  it('is not a number that sends, or one that never had a chat', () => {
    expect(still({})).toEqual([false]);
    expect(still({ provider: 'whapi', registered_at: null })).toEqual([false]);
    expect(still({ status: 'disconnected', connected_at: null })).toEqual([
      false,
    ]);
  });
});

describe('summaryOf', () => {
  it('counts what stopped, what is starting up and what is not known', () => {
    expect(
      summaryOf(
        [
          row({ id: 'a' }),
          row({ id: 'b', status: 'disconnected' }),
          row({ id: 'c', provider: 'meta' }),
          row({ id: 'd' }),
        ],
        { d: { linked: null, reconnecting: true } }
      )
    ).toEqual({ total: 4, stopped: 1, starting: 1, open: 1 });
  });
  it('agrees with isStopped', () => {
    expect(isStopped('working')).toBe(false);
    expect(isStopped('checking')).toBe(false);
    expect(isStopped('unpaid')).toBe(true);
  });
});

describe('numberPhone', () => {
  it('reads a phone from the row, and the official one from Meta', () => {
    expect(numberPhone(row())).toBe('+971500000101');
    expect(
      numberPhone(row({ waba_id: null }), { linked: true, phone: '97150' })
    ).toBe('+97150');
    const meta = row({ provider: 'meta', waba_id: '491532200719769' });
    expect(numberPhone(meta)).toBeNull();
    expect(numberPhone(meta, { linked: true, phone: '+971 50 000 0103' })).toBe(
      '+971500000103'
    );
  });
});

describe('splitNumbers', () => {
  it('keeps personal numbers apart and the default first', () => {
    const { company, personal } = splitNumbers([
      row({ id: 'old' }),
      row({ id: 'mine', is_personal: true }),
      row({ id: 'main', is_primary: true }),
    ]);
    expect(company.map((n) => n.id)).toEqual(['main', 'old']);
    expect(personal.map((n) => n.id)).toEqual(['mine']);
  });
});
