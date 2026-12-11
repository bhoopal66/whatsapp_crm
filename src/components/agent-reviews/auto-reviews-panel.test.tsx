// The automatic reviews as drawn, from given data (no DOM here: what a
// press does is the routes' and the helpers' tests). A missing or broken
// text throws, so every case below also proves its words exist.
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/components/contacts/recording-player', () => ({
  RecordingPlayer: ({ call }: { call: { id: string } }) => (
    <i data-player={call.id} />
  ),
}));

import ar from '../../../messages/ar.json';
import en from '../../../messages/en.json';
import ko from '../../../messages/ko.json';
import {
  AUTO_REVIEW_FAILURES,
  AUTO_REVIEW_PAUSES,
  AUTO_REVIEW_SKIPS,
  type AutoReviewAgent,
  type AutoReviewCall,
  type AutoReviewOverview,
} from '@/lib/agent-reviews/auto-types';
import type { AutoReviewAnswer } from '@/lib/agent-reviews/auto-view';
import { parseCallAnalysis } from '@/lib/call-analysis/report';

import { CallList, ReportBody } from './auto-review-agents';
import {
  type AutoLoad,
  type AutoProblem,
  AutoReviewsCard,
} from './auto-reviews-panel';

const CATALOGUES = { en, ar, ko };
type Lang = keyof typeof CATALOGUES;
const LANGS = Object.keys(CATALOGUES) as Lang[];
const NOW = Date.parse('2026-12-10T08:00:00Z');

/** The text a reader gets, tags dropped and entities decoded. */
const words = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ');

const draw = (node: ReactElement, lang: Lang = 'en') =>
  renderToStaticMarkup(
    <NextIntlClientProvider
      locale={lang}
      messages={CATALOGUES[lang]}
      timeZone="Asia/Dubai"
      onError={(e) => {
        throw e;
      }}
    >
      {node}
    </NextIntlClientProvider>
  );

const card = (
  load: AutoLoad,
  lang: Lang = 'en',
  problem: AutoProblem | null = null
) =>
  draw(
    <AutoReviewsCard
      load={load}
      saving={null}
      retrying={false}
      problem={problem}
      openAgent={null}
      onReload={() => {}}
      onSwitch={() => {}}
      onRetry={() => {}}
      onToggleAgent={() => {}}
    />,
    lang
  );

const ready = (
  o: Partial<AutoReviewOverview>,
  rest: Partial<AutoReviewAnswer> = {}
): AutoLoad => ({
  state: 'ready',
  readAt: NOW,
  answer: {
    overview: {
      enabled: true,
      can_manage: true,
      last_run_at: '2026-12-10T07:57:00Z',
      paused_reason: null,
      paused_since: null,
      agents: [],
      ...o,
    },
    blocked: null,
    provider: 'deepseek',
    ...rest,
  },
});

const agent = (over: Partial<AutoReviewAgent>): AutoReviewAgent => ({
  user_id: 'u1',
  name: 'Sara',
  joined_at: '2026-12-01T08:00:00Z',
  window_ends_at: '2026-12-31T08:00:00Z',
  reviewed: 12,
  average: 6.8,
  recent_reviewed: 5,
  recent_average: 7,
  waiting: 0,
  failed: 0,
  last_call_day: '2026-12-09',
  ...over,
});

const call = (over: Partial<AutoReviewCall>): AutoReviewCall => ({
  call_id: 'c1',
  started_at: '2026-12-09T10:00:00Z',
  direction: 'outbound',
  talk_seconds: 725,
  state: 'done',
  reason: null,
  score: 7,
  reviewed_at: '2026-12-10T01:00:00Z',
  can_open: true,
  has_report: true,
  has_recording: true,
  legal_hold: false,
  ...over,
});

describe('the panel', () => {
  it('off and blocked: says both, with the switch off', () => {
    const html = card(ready({ enabled: false }, { blocked: 'ai_off' }));
    expect(words(html)).toContain('Off. No calls are being reviewed.');
    expect(words(html)).toContain(
      'Before you switch it on: AI is switched off in AI agent settings.'
    );
    expect(html).toMatch(/role="switch"[^>]*aria-checked="false"/);
    expect(words(html)).toContain('goes to DeepSeek (hosted in China) for');
    expect(words(html)).toContain('No new agents to show.');
  });

  it('off, for someone who cannot manage: no switch, no setup', () => {
    const html = card(
      ready({ enabled: false, can_manage: false }, { provider: null })
    );
    expect(words(html)).toContain(
      'Off. A superadmin or admin can switch it on.'
    );
    expect(html).not.toContain('role="switch"');
    expect(words(html)).not.toContain('Recordings are turned into text');
  });

  it('paused: the reason, since when, and that it goes on by itself', () => {
    const html = card(
      ready({
        paused_reason: 'ai_balance',
        paused_since: '2026-12-09T21:00:00Z',
      })
    );
    expect(html).toContain('bg-warning-soft');
    expect(words(html)).toContain('The AI account has no balance left.');
    expect(words(html)).toMatch(/Paused since Dec 10, 2026, 1:00\sAM\./);
    expect(words(html)).toContain('It goes on by itself once this is fixed.');
  });

  it('running with two agents: scores, days and what waits or failed', () => {
    const html = card(
      ready({
        agents: [
          agent({ user_id: 'u2', name: 'Omar', average: null, waiting: 2 }),
          agent({ failed: 1 }),
        ],
      })
    );
    const text = words(html);
    expect(text).toMatch(/On\. Last checked Dec 10, 2026, 11:57\sAM\./);
    expect(text).toContain('2 calls waiting');
    expect(text).toContain("1 call couldn't be reviewed");
    expect(text).toContain('Try them again');
    expect(text).toContain('Joined Dec 1, 2026, day 10 of 30');
    expect(text).toContain('6.8 / 10 12 calls');
    expect(text).toContain('Last 7 days: 7.0 / 10');
    expect(text).toContain('No calls reviewed yet');
    expect(text.indexOf('Sara')).toBeLessThan(text.indexOf('Omar'));
    expect(html.match(/aria-expanded="false"/g)).toHaveLength(2);
  });

  it('null: draws nothing', () => {
    const load = ready({});
    if (load.state === 'ready') load.answer.overview = null;
    expect(card(load)).toBe('');
  });

  it('failed: offers to try again', () => {
    expect(words(card({ state: 'failed' }))).toContain('Try again');
  });

  it('off: nothing is said about a queue nobody works on', () => {
    const agents = [agent({ failed: 1, waiting: 2 })];
    const text = words(card(ready({ enabled: false, agents })));
    expect(text).not.toContain('calls waiting');
    expect(text).not.toContain("couldn't be reviewed");
    expect(text).not.toContain('Try them again');
    expect(text).toContain('6.8 / 10');
  });

  it("an English name stays on its side of the Arabic screen's row", () => {
    const html = card(ready({ agents: [agent({})] }), 'ar');
    expect(html).toContain('<bdi>Sara</bdi>');
    expect(html).not.toContain('dir="auto"');
  });

  it('keeps the retry from someone who cannot manage', () => {
    const text = words(
      card(ready({ can_manage: false, agents: [agent({ failed: 1 })] }))
    );
    expect(text).toContain("1 call couldn't be reviewed");
    expect(text).not.toContain('Try them again');
  });
});

describe("an agent's calls", () => {
  it('a call this person can open: length, score, report and recording', () => {
    const html = draw(<CallList calls={[call({})]} />);
    expect(words(html)).toMatch(/Wed, Dec 9,? .*2:00\sPM/);
    expect(words(html)).toContain('we called 12:05 7 / 10 Report Listen');
    // Two months of calls: a player each would never end.
    expect(html).not.toContain('data-player');
    expect(words(html)).not.toContain('You see the scores.');
  });

  it('one they cannot open: the score only, and why', () => {
    const html = draw(
      <CallList calls={[call({ call_id: null, can_open: false })]} />
    );
    expect(words(html)).toContain('You see the scores.');
    expect(words(html)).toContain('7 / 10');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('data-player');
  });

  it('a score that outlived its report says so', () => {
    const html = draw(
      <CallList calls={[call({ has_report: false, has_recording: false })]} />
    );
    expect(words(html)).toContain('The report was deleted with the recording.');
    expect(html).not.toContain('<button');
  });

  it('explains a report whose score is not the counted one', () => {
    const report = parseCallAnalysis(
      JSON.stringify({
        painPoints: ['Fees'],
        coaching: { score: 5, strengths: [], improvements: ['Listen'] },
      })
    )!;
    const note = 'that report gives 5. The average counts the first score, 7.';
    expect(words(draw(<ReportBody report={report} score={7} />))).toContain(
      note
    );
    expect(words(draw(<ReportBody report={report} score={5} />))).not.toContain(
      'analysed again'
    );
    // The bullet stays with its line, whichever way the words run.
    expect(draw(<ReportBody report={report} score={5} />, 'ar')).toContain(
      '<li><bdi>Fees</bdi></li>'
    );
  });
});

describe.each(LANGS)('every state and code has words: %s', (lang) => {
  const auto = CATALOGUES[lang].AgentReviews.auto;

  it('every code, in its own words', () => {
    expect(Object.keys(auto.pauses)).toEqual([...AUTO_REVIEW_PAUSES]);
    expect(Object.keys(auto.skips)).toEqual([...AUTO_REVIEW_SKIPS]);
    expect(Object.keys(auto.failures)).toEqual([...AUTO_REVIEW_FAILURES]);
    for (const group of ['pauses', 'skips', 'failures'] as const) {
      const texts = Object.values(auto[group]);
      expect(texts.every((s) => s.trim() !== '')).toBe(true);
      expect(new Set(texts).size).toBe(texts.length);
      if (lang !== 'en')
        for (const s of texts)
          expect(Object.values(en.AgentReviews.auto[group])).not.toContain(s);
    }
  });

  it('every pause, before and after switching on', () => {
    for (const code of AUTO_REVIEW_PAUSES) {
      const since = '2026-12-09T21:00:00Z';
      expect(
        words(card(ready({ paused_reason: code, paused_since: since }), lang))
      ).toContain(auto.pauses[code]);
      expect(
        words(card(ready({ enabled: false }, { blocked: code }), lang))
      ).toContain(auto.pauses[code]);
    }
  });

  it('every other status', () => {
    const has = (load: AutoLoad, text: string) =>
      expect(words(card(load, lang))).toContain(text.split('{')[0].trim());
    has(ready({ enabled: false }), auto.status.off);
    has(ready({ enabled: false, can_manage: false }), auto.status.offAsk);
    has(ready({ last_run_at: null }), auto.status.starting);
    has(ready({}), auto.status.running);
    const stalled = ready({ last_run_at: '2026-12-10T06:00:00Z' });
    has(stalled, auto.status.stalled.split('}')[1]);
    for (const p of ['saveFailed', 'retryFailed'] as const)
      expect(words(card(ready({}), lang, p))).toContain(auto[p]);
    has({ state: 'loading' }, auto.loading);
    has({ state: 'failed' }, auto.loadFailed);
  });

  it('every state of a call, with every reason and without one', () => {
    const text = (over: Partial<AutoReviewCall>) =>
      words(draw(<CallList calls={[call({ score: null, ...over })]} />, lang));
    expect(text({ state: 'queued' })).toContain(auto.states.queued);
    expect(text({ state: 'working' })).toContain(auto.states.working);
    for (const r of AUTO_REVIEW_SKIPS)
      expect(text({ state: 'skipped', reason: r })).toContain(auto.skips[r]);
    for (const r of AUTO_REVIEW_FAILURES)
      expect(text({ state: 'failed', reason: r })).toContain(auto.failures[r]);
    for (const state of ['skipped', 'failed'] as const)
      expect(text({ state, reason: 'new_code' })).toContain(auto.noReason);
  });
});
