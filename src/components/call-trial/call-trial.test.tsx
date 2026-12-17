// The trial's page as drawn, from given data (no DOM here: what a press
// does is the routes' and the helpers' tests). A missing or broken text
// throws, so every case also proves its words exist in every language.
import { NextIntlClientProvider } from 'next-intl';
import type { ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountRole: 'admin', reviewsAllCalls: false }),
}));

import ar from '../../../messages/ar.json';
import en from '../../../messages/en.json';
import ko from '../../../messages/ko.json';
import { trialTotals } from '@/lib/call-trial/report';
import type { RunEnd } from '@/lib/call-trial/runner';
import {
  CALL_ERRORS,
  STOP_REASONS,
  type TrialOverview,
  type TrialRow,
  type TrialStatus,
} from '@/lib/call-trial/types';

import { KeyCard } from './key-card';
import { PickCard } from './pick-card';
import { TrialResults } from './results';
import { RunCard, type RunState } from './run-card';

const CATALOGUES = { en, ar, ko };
type Lang = keyof typeof CATALOGUES;
const LANGS = Object.keys(CATALOGUES) as Lang[];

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

const row = (callId: string, over: Partial<TrialRow> = {}): TrialRow => ({
  callId,
  userId: 'u1',
  status: 'done',
  error: null,
  startedAt: '2026-12-16T20:30:00Z',
  direction: 'outbound',
  talkSeconds: 90,
  customer: 'Demo Customer',
  audioSeconds: 90,
  speechMs: 4000,
  speechUsd: 0.00225,
  language: 'en',
  speakers: 2,
  words: 180,
  analysisMs: 6000,
  analysisUsd: 0.0012,
  score: 7,
  verdict: 'good',
  wordsErased: false,
  ...over,
});
const data = (over: Partial<TrialOverview> = {}): TrialOverview => ({
  key: { saved: true, savedAt: '2026-12-17T08:00:00Z' },
  people: [
    { id: 'u1', name: 'Demo One', calls: 300, seconds: 30_000, left: false },
    { id: 'u2', name: 'Demo Two', calls: 200, seconds: 20_000, left: false },
  ],
  volume: { days: 30, minSeconds: 60, calls: 12_339, seconds: 1_527_120 },
  rows: [row('c1'), row('c2', { userId: 'u2', score: 5, language: 'hi' })],
  ...over,
});
const results = (d: TrialOverview, lang: Lang = 'en') =>
  words(
    draw(
      <TrialResults
        data={d}
        retrying={false}
        onRetry={() => {}}
        onOpen={() => {}}
      />,
      lang
    )
  );

describe('TrialResults', () => {
  it('shows what the calls cost, and what a month of every call would', () => {
    const text = results(data());
    expect(text).toContain('Cost so far $0.0069');
    expect(text).toContain('AED 0.0253');
    expect(text).toContain('Seconds per call 10');
    expect(text).toContain('Average score out of 10 6.0');
    // 25,452 minutes at 0.0015, and 12,339 analyses at 0.0012.
    expect(text).toMatch(
      /last 30 days .* 12,339 25,452 \$38\.18 \$14\.81 \$52\.98 AED 194\.5\d/
    );
    expect(text).toContain("at this trial's cost per analysis");
  });

  it("shows the call's time in the UAE and never a word of it", () => {
    const text = results(data());
    expect(text).toContain('Dec 17, 2026, 12:30 AM');
    expect(text).toContain('Demo Customer');
    expect(text).toContain('Hindi');
  });

  it('says it is an estimate before the first result', () => {
    const text = results(
      data({
        rows: [
          row('c1', {
            status: 'queued',
            audioSeconds: null,
            speechUsd: 0,
            analysisUsd: 0,
            score: null,
            verdict: null,
            language: null,
            words: null,
          }),
        ],
      })
    );
    expect(text).toContain('estimated before the first result');
    expect(text).toContain('Cost per call —');
    expect(text).toContain('Nothing written down yet.');
  });

  it('offers another try only when it can help', () => {
    const failed = (error: string) =>
      results(data({ rows: [row('c1', { status: 'failed', error })] }));
    expect(failed('timeout')).toContain('Try these again');
    expect(failed('no_speech')).not.toContain('Try these again');
  });

  it.each(LANGS)('has every word in %s', (lang) => {
    const states: TrialStatus[] = [
      'queued',
      'transcribing',
      'transcribed',
      'analysing',
      'done',
      'failed',
    ];
    const rows = [
      ...states.map((status, i) =>
        row(`s${i}`, { status, error: status === 'failed' ? 'timeout' : null })
      ),
      ...CALL_ERRORS.map((error) => row(error, { status: 'failed', error })),
      row('v1', { verdict: null }),
      row('v2', { verdict: 'partly' }),
      row('v3', { verdict: 'poor', language: null, customer: null }),
      row('v4', { userId: 'unknown' }),
    ];
    const text = results(data({ rows }), lang);
    expect(text).not.toContain('CallTrial');
    if (lang !== 'en') expect(text).not.toMatch(/Cost|Calls|Waiting/);
  });
});

describe('the cards', () => {
  const noop = () => {};

  it.each(LANGS)(
    'tell how to get a key, then only that it is saved (%s)',
    (lang) => {
      const without = words(
        draw(
          <KeyCard state={{ saved: false, savedAt: null }} onChange={noop} />,
          lang
        )
      );
      expect(without).toContain('api.together.ai');
      const saved = draw(
        <KeyCard
          state={{ saved: true, savedAt: '2026-12-17T08:00:00Z' }}
          onChange={noop}
        />,
        lang
      );
      expect(saved).not.toContain('<input');
      expect(words(saved)).toContain('Together AI');
    }
  );

  it.each(LANGS)('offer the two people with most calls (%s)', (lang) => {
    const pick = (d: TrialOverview) =>
      draw(
        <PickCard data={d} running={false} starting={false} onStart={noop} />,
        lang
      );
    const html = pick(data({ rows: [] }));
    expect(html).toContain('Demo One');
    expect(html).toContain('Demo Two');
    // Nothing starts before the cost is known.
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>(?!.*<button)/);
    expect(words(pick(data({ people: [] }))).length).toBeGreaterThan(5);
    expect(pick(data({ key: { saved: false, savedAt: null } }))).toBeTruthy();
  });

  it.each(LANGS)('say how every run ends (%s)', (lang) => {
    const totals = trialTotals([row('c1'), row('c2', { status: 'queued' })]);
    const card = (run: RunState, end: RunEnd | null) =>
      words(
        draw(
          <RunCard
            totals={totals}
            run={run}
            end={end}
            keySaved
            onContinue={noop}
            onPause={noop}
            onClear={noop}
          />,
          lang
        )
      );
    const ends: RunEnd[] = ['finished', 'paused', 'failed', ...STOP_REASONS];
    const texts = [
      ...ends.map((end) => card('idle', end)),
      card('idle', null),
      card('running', null),
      card('pausing', null),
    ];
    expect(new Set(texts).size).toBe(texts.length);
    if (lang === 'en') {
      expect(texts[0]).toContain('1 of 2 calls done');
      expect(card('idle', 'no_credit')).toContain('no credit left');
    }
  });

  it('offers to take calls out only while one is not sent yet', () => {
    const clear = (...rows: TrialRow[]) =>
      words(
        draw(
          <RunCard
            totals={trialTotals(rows)}
            run="idle"
            end={null}
            keySaved
            onContinue={noop}
            onPause={noop}
            onClear={noop}
          />
        )
      ).includes(en.CallTrial.run.clear);
    expect(clear(row('c1', { status: 'queued' }))).toBe(true);
    // Written down already: it waits only for its analysis.
    expect(clear(row('c1', { status: 'transcribed' }))).toBe(false);
  });

  it('draws no run card when nothing waits and nothing ended', () => {
    expect(
      draw(
        <RunCard
          totals={trialTotals([row('c1')])}
          run="idle"
          end={null}
          keySaved
          onContinue={noop}
          onPause={noop}
          onClear={noop}
        />
      )
    ).toBe('');
  });
});
