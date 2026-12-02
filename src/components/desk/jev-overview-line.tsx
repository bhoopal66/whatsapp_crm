'use client';

/**
 * The Overview's Jev line (design 8.7): the banks Jev is on and in shadow
 * for, its Strong precision over the last 7 days against the workspace's
 * target, and a Turn off for owners and admins. Advice about advice: it
 * reads 367's settings and desk_judge_precision and changes nothing but
 * the workspace switch. Nothing is shown when the settings cannot be read
 * (367 not applied); a precision read that fails drops only that part.
 */
import { useCallback, useEffect, useState } from 'react';
import { useLocale, useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  jevBankModes,
  strongPrecision,
  type JudgeSettings,
} from '@/lib/desk/judge';

import { deskApi } from './desk-api';

/** Strong answers a person decided in the window, and how many matched. */
export interface StrongTally {
  decided: number;
  correct: number;
}

export interface JevOverview {
  /** Null until read, and when it cannot be read. */
  settings: JudgeSettings | null;
  /** Null: nothing decided yet; undefined: not read (or refused). */
  strong: StrongTally | null | undefined;
  busy: boolean;
  turnOff: () => void;
}

/**
 * Reads the settings and the precision once, in parallel with whatever
 * the caller loads. Turn off sends the workspace switch off and keeps the
 * target as it was; the database decides who may.
 */
export function useJevOverview(): JevOverview {
  const t = useTranslations('Desk.overview.jev');
  const [settings, setSettings] = useState<JudgeSettings | null>(null);
  const [strong, setStrong] = useState<StrongTally | null | undefined>(
    undefined
  );
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let live = true;
    void deskApi.judge().then((r) => {
      if (live && r.ok) setSettings(r.data);
    });
    void deskApi.judgePrecision().then((r) => {
      if (live && r.ok) setStrong(strongPrecision(r.data.rows));
    });
    return () => {
      live = false;
    };
  }, []);
  const turnOff = useCallback(() => {
    if (!settings || busy) return;
    setBusy(true);
    void deskApi.setJudge(false, settings.strongTarget).then((r) => {
      setBusy(false);
      if (r.ok) {
        setSettings(r.data);
        toast.success(t('turnedOff'));
      } else toast.error(r.error);
    });
  }, [settings, busy, t]);
  return { settings, strong, busy, turnOff };
}

export function JevOverviewLine({
  settings,
  strong,
  busy,
  turnOff,
  nameOf,
  canTurnOff,
}: JevOverview & {
  nameOf: (bankCode: string) => string;
  canTurnOff: boolean;
}) {
  const t = useTranslations('Desk.overview.jev');
  const locale = useLocale();
  if (!settings) return null;
  const pct = (n: number) =>
    new Intl.NumberFormat(locale, {
      style: 'percent',
      maximumFractionDigits: 1,
    }).format(n);
  const list = (names: string[]) => names.join(t('separator'));
  const modes = jevBankModes(settings, nameOf);
  const state = !settings.enabled
    ? t('off')
    : modes.on.length + modes.shadow.length === 0
      ? t('noBank')
      : [
          modes.on.length > 0 ? t('onBanks', { banks: list(modes.on) }) : '',
          modes.shadow.length > 0
            ? t('shadowBanks', { banks: list(modes.shadow) })
            : '',
        ]
          .filter((s) => s !== '')
          .join(' ');
  // Switched off, a week that decided nothing says nothing.
  const showPrecision =
    strong !== undefined && (settings.enabled || strong !== null);
  return (
    <div className="mt-3 flex flex-wrap items-center gap-x-6 gap-y-2 border-t pt-3 text-sm">
      <span>
        <span className="font-medium">{t('label')}</span> {state}
      </span>
      {showPrecision &&
        (strong ? (
          <span
            className={
              strong.correct / strong.decided >= settings.strongTarget
                ? 'text-success'
                : 'text-warning'
            }
          >
            {t('precision', {
              rate: pct(strong.correct / strong.decided),
              correct: strong.correct,
              decided: strong.decided,
              target: pct(settings.strongTarget),
            })}
          </span>
        ) : (
          <span className="text-muted-foreground">{t('noneDecided')}</span>
        ))}
      {settings.enabled && canTurnOff && (
        <Button size="sm" variant="outline" onClick={turnOff} disabled={busy}>
          {t('turnOff')}
        </Button>
      )}
    </div>
  );
}
