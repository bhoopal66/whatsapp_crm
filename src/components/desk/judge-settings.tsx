'use client';

/**
 * Jev on desk uploads (migration 367), owners and admins: the workspace
 * switch (off by default) and each bank's mode. Shadow first: Jev answers
 * each upload and the answers are stored for the evaluation, but nobody
 * sees them. On shows a band only where a threshold has been set after
 * that evaluation. Saved on each change; the server decides who may.
 */
import { useCallback, useEffect, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import { canEditSettings } from '@/lib/auth/roles';
import {
  JUDGE_MODES,
  judgeQuestionKey,
  parseThresholdInput,
  thresholdPairError,
  thresholdRows,
  type JudgeMode,
  type JudgeSettings,
  type JudgeThreshold,
} from '@/lib/desk/judge';

import { deskApi, type DeskAnswer } from './desk-api';
import { DeskSelect } from './desk-select';
import { LoadFailed } from './load-failed';

export function JudgeSettingsCard() {
  const t = useTranslations('Desk');
  const { accountRole } = useAuth();
  const canEdit = !!accountRole && canEditSettings(accountRole);
  const [s, setS] = useState<JudgeSettings | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const load = useCallback(
    () =>
      deskApi.judge().then((r) => {
        setFailed(!r.ok);
        if (r.ok) setS(r.data);
        else toast.error(r.error);
      }),
    []
  );
  useEffect(() => {
    void load();
  }, [load]);
  if (!s)
    return failed ? (
      <Card>
        <CardContent>
          <LoadFailed title={t('judge.title')} onRetry={load} />
        </CardContent>
      </Card>
    ) : null;
  const apply = async (p: Promise<DeskAnswer<JudgeSettings>>) => {
    setBusy(true);
    const r = await p;
    if (r.ok) {
      setS(r.data);
      toast.success(t('judge.saved'));
    } else toast.error(r.error);
    setBusy(false);
  };
  return (
    <Card>
      <CardContent className="space-y-4 text-sm">
        <div className="flex items-start gap-4">
          <div className="min-w-0 flex-1">
            <h2 className="text-foreground text-base font-semibold">
              {t('judge.title')}
            </h2>
            <p className="text-muted-foreground">{t('judge.hint')}</p>
          </div>
          <Switch
            checked={s.enabled}
            onCheckedChange={(v) =>
              void apply(deskApi.setJudge(v, s.strongTarget))
            }
            disabled={busy}
            aria-label={t('judge.title')}
          />
        </div>
        {s.enabled && s.banks.length > 0 && (
          <ul className="divide-border divide-y rounded-md border">
            {s.banks.map((b) => (
              <li
                key={b.bankCode}
                className="flex flex-wrap items-center gap-3 px-3 py-2"
              >
                <span className="text-foreground min-w-0 flex-1">
                  {b.bankCode}
                </span>
                <DeskSelect
                  className="w-40"
                  ariaLabel={t('judge.modeFor', { bank: b.bankCode })}
                  value={b.mode}
                  placeholder={t('judge.modes.off')}
                  disabled={busy}
                  options={JUDGE_MODES.map((m) => ({
                    value: m,
                    label: t(`judge.modes.${m}`),
                  }))}
                  onChange={(v) =>
                    void apply(deskApi.setJudgeBank(b.bankCode, v as JudgeMode))
                  }
                />
              </li>
            ))}
          </ul>
        )}
        {s.enabled && (
          <p className="text-muted-foreground text-xs">
            {t('judge.noBankShadow')}
          </p>
        )}
        {s.enabled && (
          <section className="space-y-2" aria-labelledby="judge-thresholds">
            <h3
              id="judge-thresholds"
              className="text-foreground text-sm font-semibold"
            >
              {t('judge.thresholds.title')}
            </h3>
            <p className="text-muted-foreground text-xs">
              {t('judge.thresholds.hint')}
            </p>
            <ul className="divide-border divide-y rounded-md border">
              {thresholdRows(s.thresholds).map((row) => (
                <ThresholdRow
                  key={`${row.questionId}-${row.strong}-${row.possible}-${row.demotedAt}`}
                  row={row}
                  canEdit={canEdit}
                  busy={busy}
                  onSave={(strong, possible) =>
                    void apply(
                      deskApi.setJudgeThreshold(
                        row.questionId,
                        strong,
                        possible
                      )
                    )
                  }
                />
              ))}
            </ul>
          </section>
        )}
      </CardContent>
    </Card>
  );
}

const text = (v: number | null) => (v === null ? '' : String(v));

/**
 * One question's Strong / Possible thresholds. Blank is "never given";
 * checked here as the route and 367 check them, and saved on its own.
 */
function ThresholdRow({
  row,
  canEdit,
  busy,
  onSave,
}: {
  row: JudgeThreshold;
  canEdit: boolean;
  busy: boolean;
  onSave: (strong: number | null, possible: number | null) => void;
}) {
  const t = useTranslations('Desk');
  const [strong, setStrong] = useState(text(row.strong));
  const [possible, setPossible] = useState(text(row.possible));
  const st = parseThresholdInput(strong);
  const po = parseThresholdInput(possible);
  const error = thresholdPairError(st, po);
  const changed =
    strong !== text(row.strong) || possible !== text(row.possible);
  const question = t(`jevRead.questions.${judgeQuestionKey(row.questionId)}`);
  return (
    <li className="flex flex-wrap items-center gap-3 px-3 py-2">
      <div className="min-w-0 flex-1">
        <p className="text-foreground">
          <span className="text-muted-foreground me-1.5 font-mono text-xs">
            {row.questionId}
          </span>
          {question}
        </p>
        {row.demotedAt && (
          <p className="text-warning text-xs">
            {t('judge.thresholds.demoted')}
          </p>
        )}
        {error && (
          <p className="text-destructive text-xs" role="alert">
            {t(`judge.thresholds.errors.${error}`)}
          </p>
        )}
      </div>
      {(['strong', 'possible'] as const).map((band) => (
        <label key={band} className="flex items-center gap-1.5 text-xs">
          <span className="text-muted-foreground">
            {t(`jevRead.bands.${band}`)}
          </span>
          <Input
            className="h-8 w-20"
            inputMode="decimal"
            placeholder={t('judge.thresholds.never')}
            value={band === 'strong' ? strong : possible}
            onChange={(e) =>
              (band === 'strong' ? setStrong : setPossible)(e.target.value)
            }
            readOnly={!canEdit}
            disabled={busy}
            aria-label={t('judge.thresholds.fieldFor', {
              band: t(`jevRead.bands.${band}`),
              question: row.questionId,
            })}
          />
        </label>
      ))}
      {canEdit && (
        <Button
          size="sm"
          variant="outline"
          disabled={busy || !changed || error !== null}
          onClick={() => {
            if (st !== undefined && po !== undefined) onSave(st, po);
          }}
        >
          {t('judge.thresholds.save')}
        </Button>
      )}
    </li>
  );
}
