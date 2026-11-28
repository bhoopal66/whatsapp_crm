import { describe, expect, it } from 'vitest';
import { createTranslator } from 'next-intl';

import en from '../../../../messages/en.json';
import {
  aiDraftBox,
  callHeading,
  callTone,
  callsSidebar,
  editBox,
  EMPTY_COMPOSER_BOX,
  placeDraft,
  restoreBox,
  entryHeading,
  filterTimeline,
  groupByDay,
  maskPhone,
  mergeTimeline,
  applyRecordingSpeed,
  needsRecordingLink,
  RECORDING_SKIP_SECONDS,
  RECORDING_SPEEDS,
  recordingErrorStep,
  recordingSeekStep,
  recordingSpeed,
  recordingTime,
  seekKeyTarget,
  seekTargetFromFraction,
  skipTarget,
  RECORDING_LINK_FRESH_MS,
  recordingView,
  refusalView,
  missedDraftOffer,
  missedDraftText,
  missedTaskFor,
  noAudioView,
  monthSummaryParts,
  openMissedTasks,
  openTaskLine,
  playerClock,
  recentPeople,
  splitCallLog,
  startOfDay,
  takeComposerPrefill,
  taskStrip,
  teamOnCustomer,
  withPrefill,
  type Part,
  type TimelineCall,
} from '../timeline';

const TZ = 'Asia/Dubai';
const t = createTranslator({
  locale: 'en',
  messages: en,
  namespace: 'CustomerTimeline',
});
const say = (p: Part) =>
  typeof p === 'string' ? p : t(p.key as never, p.values as never);
const line = (h: { label: Part; details: Part[] }) =>
  [say(h.label), ...h.details.map(say)].join(' · ');

// 2026-10-12 12:00 in Dubai (UTC+4).
const NOW = Date.parse('2026-10-12T08:00:00Z');

const call = (over: Partial<TimelineCall> = {}): TimelineCall => ({
  id: 'c1',
  direction: 'inbound',
  status: 'answered',
  startedAt: '2026-10-12T06:53:00Z',
  answeredAt: '2026-10-12T06:53:10Z',
  ringSeconds: 10,
  talkSeconds: 378,
  userId: 'u-sara',
  userName: 'Sara',
  disposition: 'docs_requested',
  notes: 'Wants the salary letter checklist',
  recordingState: 'fetched',
  ...over,
});
const missed = call({
  id: 'c2',
  status: 'no_answer',
  startedAt: '2026-10-12T07:40:00Z',
  answeredAt: null,
  ringSeconds: 24,
  talkSeconds: 0,
  disposition: null,
});

const sources = {
  calls: [call(), missed],
  messages: [
    {
      id: 'm1',
      senderType: 'customer',
      senderId: null,
      senderName: null,
      text: 'Sent the docs',
      contentType: 'text',
      createdAt: '2026-10-12T06:52:00Z',
    },
  ],
  notes: [
    {
      id: 'n1',
      text: 'VIP',
      authorName: 'Faisal',
      createdAt: '2026-10-11T05:00:00Z',
    },
  ],
  internal: [
    {
      id: 'i1',
      channelId: 'ch1',
      channelName: 'mashreq-desk',
      authorName: 'Faisal',
      body: 'Can someone call Khalid?',
      createdAt: '2026-10-12T06:31:00Z',
    },
  ],
};

describe('mergeTimeline / filterTimeline', () => {
  it('merges the four sources newest first and drops undated rows', () => {
    const entries = mergeTimeline({
      ...sources,
      notes: [
        ...sources.notes,
        { ...sources.notes[0], id: 'n2', createdAt: 'x' },
      ],
    });
    expect(entries.map((e) => e.id)).toEqual(['c2', 'c1', 'm1', 'i1', 'n1']);
  });

  it('keeps each filter to its own kinds', () => {
    const entries = mergeTimeline(sources);
    const kinds = (f: Parameters<typeof filterTimeline>[1]) =>
      filterTimeline(entries, f).map((e) => e.kind);
    expect(kinds('calls')).toEqual(['call', 'call']);
    expect(kinds('whatsapp')).toEqual(['whatsapp']);
    expect(kinds('notes')).toEqual(['internal', 'note']);
    expect(kinds('all')).toHaveLength(5);
  });
});

describe('groupByDay', () => {
  it('labels today, yesterday and older days in the zone', () => {
    const groups = groupByDay(
      [
        { at: '2026-10-12T07:00:00Z' },
        // 21:30 UTC on the 11th is already the 12th in Dubai.
        { at: '2026-10-11T21:30:00Z' },
        { at: '2026-10-11T05:00:00Z' },
        { at: '2026-10-01T05:00:00Z' },
      ],
      (x) => x.at,
      NOW,
      TZ
    );
    expect(groups.map((g) => [g.label, g.key, g.items.length])).toEqual([
      ['today', '2026-10-12', 2],
      ['yesterday', '2026-10-11', 1],
      ['date', '2026-10-01', 1],
    ]);
  });
});

describe('headings', () => {
  it('reads a call missed by its final status, as the reports do', () => {
    expect(callTone(missed)).toBe('missed');
    // Answered in a live frame, then sent on to a leg nobody took (098).
    expect(callTone({ ...missed, answeredAt: missed.startedAt })).toBe(
      'missed'
    );
    expect(callTone(call())).toBe('ok');
    expect(callTone({ ...missed, direction: 'outbound' })).toBe('ok');
  });

  it('words a missed call with who it rang and for how long', () => {
    const h = callHeading(missed, {
      timeZone: TZ,
      locale: 'en',
      rang: ['Sara', 'Faisal', 'Sara'],
    });
    expect(line(h)).toBe(
      'Missed call · incoming · 11:40 · rang Sara and Faisal for 24 s'
    );
  });

  it('falls back to the one person a call names when it kept no ring list', () => {
    const at = { timeZone: TZ, locale: 'en' };
    const sara = { ...missed, userName: 'Sara' };
    expect(line(callHeading(sara, { ...at, rang: [] }))).toBe(
      'Missed call · incoming · 11:40 · rang Sara for 24 s'
    );
    expect(line(callHeading(sara, { ...at, rang: ['Faisal'] }))).toBe(
      'Missed call · incoming · 11:40 · rang Faisal for 24 s'
    );
  });

  it('keeps what was said of a call passed on and missed at the end', () => {
    const passedOn = call({ status: 'no_answer', userName: 'Sara' });
    expect(callTone(passedOn)).toBe('missed');
    const text = line(
      callHeading(passedOn, { timeZone: TZ, locale: 'en', rang: ['Sara'] })
    );
    expect(text).toContain('Missed call · incoming');
    expect(text).toContain('6 min 18 s · Docs requested');
    expect(line(callHeading(missed, { timeZone: TZ, locale: 'en' }))).toBe(
      'Missed call · incoming · 11:40 · rang Sara for 24 s'
    );
  });

  it('words an answered call with the duration and outcome', () => {
    expect(line(callHeading(call(), { timeZone: TZ, locale: 'en' }))).toBe(
      'Incoming call · answered by Sara · 10:53 · 6 min 18 s · Docs requested'
    );
    expect(
      line(
        callHeading(
          call({
            direction: 'outbound',
            status: 'busy',
            answeredAt: null,
            disposition: null,
          }),
          { timeZone: TZ, locale: 'en' }
        )
      )
    ).toBe('Outgoing call · Sara · 10:53 · busy');
  });

  it('words WhatsApp, internal and note entries', () => {
    const [, , wa, internal, note] = mergeTimeline(sources);
    const ctx = { timeZone: TZ, locale: 'en', contactName: 'Khalid' };
    expect(line(entryHeading(wa, ctx))).toBe('WhatsApp · 10:52 · from Khalid');
    expect(line(entryHeading(internal, ctx))).toBe(
      '#mashreq-desk · 10:31 · Faisal · internal'
    );
    expect(line(entryHeading(note, ctx))).toBe('Note · 09:00 · Faisal');
  });
});

describe('tasks', () => {
  const task = {
    id: 't1',
    kind: 'missed_call',
    title: 'Call back Khalid',
    status: 'open',
    due_at: '2026-10-12T08:10:00Z',
    assigned_to: 'u-sara',
    source_ref: 'call:c2',
    meta: { call_id: 'c2' },
  };

  it('finds the missed call task and words its strip', () => {
    expect(missedTaskFor('c2', [task])).toBe(task);
    expect(missedTaskFor('c1', [task])).toBeNull();
    // A repeat call folded into the task finds it too.
    const folded = { ...task, meta: { call_id: 'c2', call_ids: ['c2', 'c3'] } };
    expect(missedTaskFor('c3', [folded])).toBe(folded);
    expect(say(taskStrip(task, 'Sara', TZ))).toBe(
      'Task for Sara: call back by 12:10'
    );
    expect(say(taskStrip({ due_at: null }, null, TZ))).toBe('Task: call back');
    expect(say(openTaskLine(task, TZ))).toBe('Call back Khalid — due 12:10');
  });

  it('counts my open missed-call tasks only', () => {
    expect(
      openMissedTasks(
        [
          task,
          { ...task, status: 'done' },
          { ...task, assigned_to: 'u-other' },
          { ...task, kind: 'manual' },
        ],
        'u-sara'
      )
    ).toBe(1);
    expect(openMissedTasks([task], null)).toBe(0);
  });
});

describe('right column', () => {
  it('words the month summary', () => {
    const p = monthSummaryParts({
      total: 5,
      answered: 3,
      missed: 2,
      talkSeconds: 1020,
    });
    expect(say(p.counts)).toBe('5 calls · 3 answered · 2 missed');
    expect(say(p.talk)).toBe('Talk time 17 min');
    expect(
      say(
        monthSummaryParts({ total: 1, answered: 1, missed: 0, talkSeconds: 0 })
          .counts
      )
    ).toBe('1 call · 1 answered · 0 missed');
  });

  it('lists the owner, the assignee, then recent people once each', () => {
    const recent = recentPeople(mergeTimeline(sources));
    expect(recent).toEqual(['u-sara']);
    expect(
      teamOnCustomer({
        ownerId: 'u-rm',
        assigneeId: 'u-sara',
        recent: [...recent, 'u-rm', 'u-x'],
      })
    ).toEqual([
      { userId: 'u-rm', role: 'ownerRm' },
      { userId: 'u-sara', role: 'assignee' },
      { userId: 'u-x', role: 'recent' },
    ]);
  });

  it('masks a phone like chat_mask_phone', () => {
    expect(maskPhone('+971 50 123 4512')).toBe('+971 XXXXXXX12');
    expect(maskPhone('+44 7700 900123')).toBe('+44 XXXXXXXX23');
    expect(maskPhone('')).toBe('');
  });

  it('formats the player clock', () => {
    expect(playerClock(378)).toBe('6:18');
    expect(playerClock(null)).toBe('0:00');
  });
});

describe('calls page and sidebar', () => {
  it('splits the log into today and older in the zone', () => {
    const s = splitCallLog(
      [
        { startedAt: '2026-10-12T07:00:00Z' },
        { startedAt: '2026-10-11T12:00:00Z' },
      ],
      NOW,
      TZ
    );
    expect([s.today.length, s.older.length]).toEqual([1, 1]);
    expect(startOfDay(NOW, TZ)).toBe('2026-10-11T20:00:00.000Z');
  });

  it('shows CALLS to staff with an extension or a PBX in the workspace', () => {
    const me = {
      extension: '1012',
      softphoneEnabled: true,
      softphoneAvailable: true,
    };
    const base = {
      isBankGuest: false,
      workspaceHasPbx: false,
      softphone: 'ready' as const,
    };
    expect(callsSidebar({ ...base, me })).toEqual({
      visible: true,
      line: { kind: 'softphone', extension: '1012' },
    });
    expect(
      callsSidebar({
        ...base,
        me: { ...me, softphoneAvailable: false },
        workspaceHasPbx: true,
      }).line
    ).toEqual({ kind: 'desk', extension: '1012' });
    expect(
      callsSidebar({ ...base, me: { extension: null }, workspaceHasPbx: true })
    ).toEqual({ visible: true, line: null });
    expect(callsSidebar({ ...base, me: { extension: null } }).visible).toBe(
      false
    );
    expect(
      callsSidebar({ ...base, isBankGuest: true, me, workspaceHasPbx: true })
        .visible
    ).toBe(false);
  });

  it('says the softphone is ready only once it has registered', () => {
    const me = {
      extension: '1012',
      softphoneEnabled: true,
      softphoneAvailable: true,
    };
    const kind = (softphone: Parameters<typeof callsSidebar>[0]['softphone']) =>
      callsSidebar({ isBankGuest: false, me, workspaceHasPbx: true, softphone })
        .line?.kind;
    expect(kind('ready')).toBe('softphone');
    expect(kind('loading')).toBe('softphoneConnecting');
    expect(kind('connecting')).toBe('softphoneConnecting');
    expect(kind('reconnecting')).toBe('softphoneConnecting');
    expect(kind('error')).toBe('softphoneError');
    expect(kind('off')).toBe('desk');
  });

  it('hands a composer prefill over once', () => {
    const store = new Map([
      ['wacrm:composer-prefill:cv1', 'Sorry we missed your call'],
    ]);
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      removeItem: (k: string) => void store.delete(k),
    };
    expect(takeComposerPrefill(storage, 'cv1')).toBe(
      'Sorry we missed your call'
    );
    expect(takeComposerPrefill(storage, 'cv1')).toBeNull();
    expect(takeComposerPrefill(null, 'cv1')).toBeNull();
  });
});

describe('missed-call WhatsApp draft', () => {
  const clean = { do_not_contact_at: null, opted_out_at: null };
  const dnc = {
    do_not_contact_at: '2026-10-01T09:00:00Z',
    do_not_contact_reason: ' Asked on the phone ',
    opted_out_at: null,
  };
  const optedOut = { do_not_contact_at: null, opted_out_at: '2026-10-02' };

  it('offers a draft only while the workspace turned it on', () => {
    expect(missedDraftOffer(false, clean)).toEqual({ kind: 'off' });
    // Off says nothing, whoever the customer is.
    expect(missedDraftOffer(false, dnc)).toEqual({ kind: 'off' });
    expect(missedDraftOffer(true, clean)).toEqual({ kind: 'offer' });
  });

  it('never offers one to a do-not-contact or opted-out customer, and says why', () => {
    const why = (d: ReturnType<typeof missedDraftOffer>) =>
      d.kind === 'blocked' ? say(d.reason) : d.kind;
    expect(why(missedDraftOffer(true, dnc))).toBe(
      'No WhatsApp draft: the customer is do-not-contact (Asked on the phone)'
    );
    expect(
      why(missedDraftOffer(true, { ...dnc, do_not_contact_reason: null }))
    ).toBe('No WhatsApp draft: the customer is do-not-contact');
    expect(why(missedDraftOffer(true, optedOut))).toBe(
      'No WhatsApp draft: the customer opted out of messages'
    );
  });

  it('greets the customer by name when known', () => {
    expect(say(missedDraftText(' Khalid '))).toBe(
      'Hi Khalid, sorry we missed your call — how can we help?'
    );
    expect(say(missedDraftText(null))).toBe(
      'Sorry we missed your call — how can we help?'
    );
  });

  it('adds a prefill to the box without replacing typed words', () => {
    expect(withPrefill('', 'Hi Khalid')).toBe('Hi Khalid');
    expect(withPrefill('  ', 'Hi Khalid')).toBe('Hi Khalid');
    expect(withPrefill('Noted. ', 'Hi Khalid')).toBe('Noted.\n\nHi Khalid');
    expect(withPrefill('Hi Khalid', 'Hi Khalid')).toBe('Hi Khalid');
  });

  it('marks the box as the draft until it is emptied, edits included', () => {
    const placed = placeDraft(
      { text: 'Noted. ', origin: null },
      'Hi Khalid',
      'missed_call_draft'
    );
    expect(placed).toEqual({
      text: 'Noted.\n\nHi Khalid',
      origin: 'missed_call_draft',
    });
    // An edited draft is still the draft: its send is consent-checked.
    expect(editBox(placed, 'Hi Khalid, call me back').origin).toBe(
      'missed_call_draft'
    );
    // Emptied (cleared, sent, or edited away entirely), it is not.
    expect(editBox(placed, '  ')).toEqual({ text: '  ', origin: null });
    expect(editBox(editBox(placed, ''), 'Typed')).toEqual({
      text: 'Typed',
      origin: null,
    });
    expect(editBox(EMPTY_COMPOSER_BOX, 'Typed').origin).toBeNull();
  });

  it('an AI draft from the missed-call text keeps its consent mark, Undo too', () => {
    const marked = { text: 'Hi Khalid', origin: 'missed_call_draft' as const };
    const drafted = aiDraftBox(
      marked,
      'Hi Khalid',
      'Hi Khalid, sorry we missed your call.'
    );
    expect(drafted).toEqual({
      text: 'Hi Khalid, sorry we missed your call.',
      origin: 'missed_call_draft',
    });
    // Undo puts the text back through an edit: the mark stays.
    expect(editBox(drafted, 'Hi Khalid').origin).toBe('missed_call_draft');
  });

  it('an AI draft into an empty box starts unmarked', () => {
    expect(aiDraftBox(EMPTY_COMPOSER_BOX, '', 'Hello!')).toEqual({
      text: 'Hello!',
      origin: null,
    });
  });

  it('an AI draft never lands over text typed since it was asked for', () => {
    const box = { text: 'ask for payslip, and', origin: null };
    expect(aiDraftBox(box, 'ask for payslip', 'Could you send…')).toBe(box);
  });

  it('restores a failed send with its origin, into an empty box only', () => {
    expect(
      restoreBox(EMPTY_COMPOSER_BOX, 'Hi Khalid', 'missed_call_draft')
    ).toEqual({ text: 'Hi Khalid', origin: 'missed_call_draft' });
    const typed = { text: 'Typed since', origin: null };
    expect(restoreBox(typed, 'Hi Khalid', 'missed_call_draft')).toBe(typed);
    expect(restoreBox(EMPTY_COMPOSER_BOX, 'Thanks', null).origin).toBeNull();
  });
});

describe('recordingView', () => {
  it('maps the call state, and a fetched call whose audio retention deleted', () => {
    expect(recordingView({ recordingState: 'fetched' })).toBe('player');
    expect(
      recordingView({ recordingState: 'fetched', recordingDeleted: true })
    ).toBe('expired');
    expect(recordingView({ recordingState: 'erased' })).toBe('erased');
    expect(recordingView({ recordingState: 'not_stored' })).toBe('notStored');
    expect(recordingView({ recordingState: 'none' })).toBeUndefined();
    expect(recordingView({ recordingState: 'failed' })).toBeUndefined();
  });
});

describe('refusalView', () => {
  it('shows what the server says happened to the audio', () => {
    expect(refusalView('expired')).toBe('expired');
    expect(refusalView('erased')).toBe('erased');
    expect(refusalView('not_stored')).toBe('notStored');
    expect(refusalView('held')).toBe('held');
    expect(refusalView(undefined)).toBe('held');
    expect(refusalView('constructor')).toBe('held');
  });
});

describe('needsRecordingLink', () => {
  it('signs a link before the first play and once one nears its 300 s expiry', () => {
    const t = 1_000_000;
    expect(needsRecordingLink(null, t)).toBe(true);
    expect(needsRecordingLink(t, t)).toBe(false);
    expect(needsRecordingLink(t, t + RECORDING_LINK_FRESH_MS - 1)).toBe(false);
    expect(needsRecordingLink(t, t + RECORDING_LINK_FRESH_MS)).toBe(true);
    expect(RECORDING_LINK_FRESH_MS).toBeLessThan(300_000);
  });
});

describe('noAudioView', () => {
  it('names only a refusal that leaves no audio to hold', () => {
    expect(noAudioView('expired')).toBe('expired');
    expect(noAudioView('erased')).toBe('erased');
    expect(noAudioView('not_stored')).toBe('notStored');
    // The audio still exists: the box and its legal hold control stay.
    expect(noAudioView('held')).toBeNull();
    expect(noAudioView('past_retention')).toBeNull();
    expect(noAudioView(undefined)).toBeNull();
    expect(noAudioView('constructor')).toBeNull();
  });
});

describe('applyRecordingSpeed', () => {
  it('sets the default rate too, so a re-signed link keeps the speed', () => {
    const el = { playbackRate: 1, defaultPlaybackRate: 1 };
    applyRecordingSpeed(el, 2);
    expect(el).toEqual({ playbackRate: 2, defaultPlaybackRate: 2 });
    applyRecordingSpeed(el, 0.75);
    expect(el).toEqual({ playbackRate: 0.75, defaultPlaybackRate: 0.75 });
    applyRecordingSpeed(el, 1);
    expect(el).toEqual({ playbackRate: 1, defaultPlaybackRate: 1 });
  });
});

describe('recording speeds', () => {
  it('offers 0.75x to 2x in order', () => {
    expect(RECORDING_SPEEDS).toEqual([0.75, 1, 1.25, 1.5, 1.75, 2]);
  });

  it('reads a menu value back, refusing anything else', () => {
    expect(recordingSpeed('1.5')).toBe(1.5);
    expect(recordingSpeed(0.75)).toBe(0.75);
    expect(recordingSpeed('3')).toBeNull();
    expect(recordingSpeed('fast')).toBeNull();
    expect(recordingSpeed(undefined)).toBeNull();
  });
});

describe('recording seek targets', () => {
  it('skips 10 s back and forward inside the recording', () => {
    expect(RECORDING_SKIP_SECONDS).toBe(10);
    expect(skipTarget(30, 10, 120)).toBe(40);
    expect(skipTarget(30, -10, 120)).toBe(20);
    expect(skipTarget(4, -10, 120)).toBe(0);
    expect(skipTarget(115, 10, 120)).toBe(120);
  });

  it('goes nowhere without a known length or a usable number', () => {
    expect(skipTarget(30, 10, 0)).toBe(0);
    expect(skipTarget(NaN, 10, 120)).toBe(0);
    expect(recordingTime(Infinity, 120)).toBe(0);
  });

  it('turns a press on the bar into a time', () => {
    expect(seekTargetFromFraction(0.5, 120)).toBe(60);
    expect(seekTargetFromFraction(0, 120)).toBe(0);
    expect(seekTargetFromFraction(1, 120)).toBe(120);
    expect(seekTargetFromFraction(1.4, 120)).toBe(120);
  });

  it('moves 5 s per arrow, and Home / End to the ends', () => {
    expect(seekKeyTarget('ArrowRight', 30, 120)).toBe(35);
    expect(seekKeyTarget('ArrowUp', 30, 120)).toBe(35);
    expect(seekKeyTarget('ArrowLeft', 30, 120)).toBe(25);
    expect(seekKeyTarget('ArrowDown', 3, 120)).toBe(0);
    expect(seekKeyTarget('Home', 30, 120)).toBe(0);
    expect(seekKeyTarget('End', 30, 120)).toBe(120);
    expect(seekKeyTarget('Enter', 30, 120)).toBeNull();
  });
});

describe('recordingSeekStep', () => {
  const t = 1_000_000;
  const stale = t - RECORDING_LINK_FRESH_MS;

  it('signs a new link first when playing on a stale one', () => {
    expect(
      recordingSeekStep({
        signedAt: stale,
        now: t,
        playing: true,
        restoring: false,
      })
    ).toBe('resign');
  });

  it('seeks the element on a fresh link, playing or paused', () => {
    for (const playing of [true, false])
      expect(
        recordingSeekStep({ signedAt: t, now: t, playing, restoring: false })
      ).toBe('direct');
  });

  it('only remembers the position when nothing needs bytes now', () => {
    // Before the first Play: the bar works, Play signs and starts there.
    expect(
      recordingSeekStep({
        signedAt: null,
        now: t,
        playing: false,
        restoring: false,
      })
    ).toBe('pending');
    // Paused for a long time: the next Play re-signs and starts there.
    expect(
      recordingSeekStep({
        signedAt: stale,
        now: t,
        playing: false,
        restoring: false,
      })
    ).toBe('pending');
    // A new source is loading: it takes the position on its metadata.
    expect(
      recordingSeekStep({ signedAt: t, now: t, playing: true, restoring: true })
    ).toBe('pending');
  });
});

describe('recordingErrorStep', () => {
  const at = { loading: false, playing: true };

  it('re-signs a fresh link that fails once, then reports', () => {
    expect(recordingErrorStep({ ...at, stale: false, retried: false })).toBe(
      'resign'
    );
    expect(recordingErrorStep({ ...at, stale: false, retried: true })).toBe(
      'fail'
    );
  });

  it('re-signs an expired link mid-listen however long the recording', () => {
    expect(recordingErrorStep({ ...at, stale: true, retried: true })).toBe(
      'resign'
    );
  });

  it('leaves a loading press to report, and only forgets a paused link', () => {
    expect(
      recordingErrorStep({
        loading: true,
        playing: true,
        stale: true,
        retried: false,
      })
    ).toBe('ignore');
    expect(
      recordingErrorStep({
        loading: false,
        playing: false,
        stale: true,
        retried: false,
      })
    ).toBe('drop');
  });
});
