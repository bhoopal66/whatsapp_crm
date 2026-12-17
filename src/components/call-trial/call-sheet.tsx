'use client';

// One call of the trial: the recording, the text by speaker and the
// analysis, and whether the text is right. The words are asked for only
// when this opens, and the server logs who opened them.

import { Loader2 } from 'lucide-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';

import { AnalysisReport } from '@/components/call-analysis/analysis-report';
import { RecordingPlayer } from '@/components/contacts/recording-player';
import { Button } from '@/components/ui/button';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import {
  CALL_ERRORS,
  VERDICTS,
  type TrialRow,
  type TrialWords,
  type Verdict,
} from '@/lib/call-trial/types';
import { playerClock } from '@/lib/pbx/timeline';
import { cn } from '@/lib/utils';

import { VERDICT_LOOK } from './results';
import { send } from './send';

type Loaded =
  | { state: 'loading' }
  | { state: 'failed' }
  | { state: 'ready'; words: TrialWords };

const hasWords = (row: TrialRow) => !row.wordsErased && (row.words ?? 0) > 0;

export function CallSheet({
  row,
  person,
  onClose,
  onVerdict,
}: {
  row: TrialRow;
  person: string;
  onClose: () => void;
  onVerdict: (callId: string, verdict: Verdict | null) => void;
}) {
  const t = useTranslations('CallTrial');
  const format = useFormatter();
  const when = row.startedAt
    ? format.dateTime(new Date(row.startedAt), {
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    : '—';
  const reason =
    row.status === 'failed'
      ? t(`errors.${CALL_ERRORS.find((e) => e === row.error) ?? 'interrupted'}`)
      : null;
  return (
    <Sheet open onOpenChange={(open) => !open && onClose()}>
      <SheetContent className="gap-0 overflow-y-auto p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
        <SheetHeader className="border-border border-b p-5 pe-12">
          <SheetTitle>
            <bdi>{row.customer ?? t('calls.noCustomer')}</bdi>
          </SheetTitle>
          <SheetDescription>
            <bdi>{person}</bdi> · {when}
          </SheetDescription>
        </SheetHeader>
        <div className="space-y-5 p-5">
          <RecordingPlayer
            call={{
              id: row.callId,
              direction: row.direction ?? 'outbound',
              status: 'answered',
              startedAt: row.startedAt ?? '',
              answeredAt: null,
              ringSeconds: null,
              talkSeconds: row.talkSeconds,
              userId: row.userId,
              userName: person,
              disposition: null,
              notes: null,
              recordingState: row.wordsErased ? 'erased' : 'fetched',
            }}
            dealId={null}
            showTranscript={false}
          />
          {hasWords(row) ? (
            <>
              {reason && (
                <p className="text-destructive text-sm">
                  {t('sheet.analysisFailed', { reason })}
                </p>
              )}
              <Judge row={row} onVerdict={onVerdict} />
              {/* The analysis comes after the text: read again then. */}
              <Words key={row.status} row={row} />
            </>
          ) : (
            <p className="text-muted-foreground text-sm">
              {row.wordsErased
                ? t('errors.erased')
                : (reason ?? t('sheet.noTextYet'))}
            </p>
          )}
        </div>
      </SheetContent>
    </Sheet>
  );
}

function Judge({
  row,
  onVerdict,
}: {
  row: TrialRow;
  onVerdict: (callId: string, verdict: Verdict | null) => void;
}) {
  const t = useTranslations('CallTrial');
  const [busy, setBusy] = useState(false);
  const save = async (pressed: Verdict) => {
    // The one already chosen takes it back.
    const verdict = row.verdict === pressed ? null : pressed;
    setBusy(true);
    const res = await send(
      `/api/call-trial/calls/${encodeURIComponent(row.callId)}`,
      'PATCH',
      { verdict }
    );
    setBusy(false);
    if (res?.ok) onVerdict(row.callId, verdict);
    else toast.error(t('sheet.verdictFailed'));
  };
  return (
    <div
      className="bg-card-2 flex flex-wrap items-center gap-2 rounded-lg px-3 py-2"
      role="group"
      aria-label={t('sheet.judge')}
    >
      <span className="text-sm">{t('sheet.judge')}</span>
      {VERDICTS.map((v) => {
        const { icon: Icon, tone } = VERDICT_LOOK[v];
        const on = row.verdict === v;
        return (
          <Button
            key={v}
            type="button"
            size="sm"
            variant={on ? 'secondary' : 'outline'}
            aria-pressed={on}
            disabled={busy}
            onClick={() => void save(v)}
          >
            <Icon className={cn('size-4', tone)} aria-hidden />
            {t(`verdict.${v}`)}
          </Button>
        );
      })}
    </div>
  );
}

function Words({ row }: { row: TrialRow }) {
  const t = useTranslations('CallTrial.sheet');
  const [loaded, setLoaded] = useState<Loaded>({ state: 'loading' });
  const read = useCallback(async () => {
    const res = await send(
      `/api/call-trial/calls/${encodeURIComponent(row.callId)}`,
      'POST'
    );
    return res?.ok && Array.isArray(res.body?.lines)
      ? ({
          state: 'ready',
          words: res.body as unknown as TrialWords,
        } satisfies Loaded)
      : ({ state: 'failed' } satisfies Loaded);
  }, [row.callId]);
  useEffect(() => {
    let off = false;
    void read().then((next) => {
      if (!off) setLoaded(next);
    });
    return () => {
      off = true;
    };
  }, [read]);

  if (loaded.state === 'loading')
    return (
      <p className="text-muted-foreground flex items-center gap-1.5 text-sm">
        <Loader2 className="size-4 animate-spin" aria-hidden />
        {t('loading')}
      </p>
    );
  if (loaded.state === 'failed')
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <p className="text-destructive" role="alert">
          {t('failed')}
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          onClick={() => {
            setLoaded({ state: 'loading' });
            void read().then(setLoaded);
          }}
        >
          {t('retry')}
        </Button>
      </div>
    );

  const { lines, teamSpeaker, insights, coaching } = loaded.words;
  const speaker = (s: number | null) =>
    s === null
      ? null
      : teamSpeaker === null
        ? t('speaker', { n: s })
        : t(s === teamSpeaker ? 'team' : 'customer');
  return (
    <>
      {insights && (
        <section className="space-y-3">
          <h3 className="text-sm font-semibold">{t('analysis')}</h3>
          <AnalysisReport
            insights={insights}
            coaching={coaching}
            coachingNote={false}
          />
        </section>
      )}
      <section className="space-y-3">
        <div>
          <h3 className="text-sm font-semibold">{t('text')}</h3>
          <p className="text-muted-foreground text-xs">{t('textHint')}</p>
        </div>
        <ol className="space-y-2 text-sm">
          {lines.map((l, i) => {
            const who = speaker(l.s);
            return (
              <li key={i} className="flex gap-3">
                <span
                  className="text-muted-foreground w-12 shrink-0 pt-0.5 text-xs tabular-nums"
                  dir="ltr"
                >
                  {playerClock(l.a)}
                </span>
                <div className="min-w-0 flex-1">
                  {who && (
                    <div
                      className={cn(
                        'text-xs font-medium',
                        l.s === teamSpeaker
                          ? 'text-info'
                          : 'text-muted-foreground'
                      )}
                    >
                      {who}
                    </div>
                  )}
                  <p dir="auto">{l.t}</p>
                </div>
              </li>
            );
          })}
        </ol>
      </section>
    </>
  );
}
