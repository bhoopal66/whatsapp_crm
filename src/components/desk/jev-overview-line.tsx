'use client';

/**
 * The Overview's Jev line (design 8.7): the banks Jev is on and in shadow
 * for, its Strong precision over the last 7 days against the workspace's
 * target, and a Turn off for owners and admins. Advice about advice: it
 * reads 367's settings and desk_judge_precision and changes nothing but
 * the workspace switch. Nothing is shown when the settings cannot be read
 * (367 not applied); a precision read that fails drops only that part.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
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
  // Refs, not state: a second click before the re-render, or an answer
  // after the tab has gone, must see the current value.
  const live = useRef(true);
  const sending = useRef(false);
  useEffect(() => {
    live.current = true;
    void deskApi.judge().then((r) => {
      if (live.current && r.ok) setSettings(r.data);
    });
    void deskApi.judgePrecision().then((r) => {
      if (live.current && r.ok) setStrong(strongPrecision(r.data.rows));
    });
    return () => {
      live.current = false;
    };
  }, []);
  const turnOff = useCallback(() => {
    if (!settings || sending.current) return;
    sending.current = true;
    setBusy(true);
    void deskApi.setJudge(false, settings.strongTarget).then((r) => {
      sending.current = false;
      if (!live.current) return;
      setBusy(false);
      if (r.ok) {
        setSettings(r.data);
        toast.success(t('turnedOff'));
      } else toast.error(r.error);
    });
  }, [settings, t]);
  return { settings, strong, busy, turnOff };
}

/**
 * The share matched, in tenths of a percent, rounded DOWN. The target is
 * stored to three places (numeric(4,3)) and the daily check demotes Strong
 * when the exact share is below it, so a share shown and coloured this way
 * meets the target exactly when the daily check says it does (0.97996
 * reads 97.9%, below 98.0%, never a rounded-up 98.0%).
 */
export function strongPermille(t: StrongTally): number {
  return Math.floor((t.correct * 1000) / t.decided + 1e-9);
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
  const pct = (permille: number) =>
    new Intl.NumberFormat(locale, {
      style: 'percent',
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(permille / 1000);
  const target = Math.round(settings.strongTarget * 1000);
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
              strongPermille(strong) >= target ? 'text-success' : 'text-warning'
            }
          >
            {t('precision', {
              rate: pct(strongPermille(strong)),
              correct: strong.correct,
              decided: strong.decided,
              target: pct(target),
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
