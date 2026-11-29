'use client';

/**
 * Jev suggestions on the case desk (migration 247), owners and admins:
 * the workspace switch (off by default), the mode (shadow first: answers
 * are stored, nothing is shown; live: sorters see suggestions), the band
 * thresholds read-only, and a reset for bands the weekly precision check
 * demoted. Loads and saves through /api/desk/judge/settings,
 * version-checked (409 STALE: reload). Thresholds are saved as read.
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import type { JudgeSettings } from '@/lib/judge/bands';

const MODES = ['shadow', 'live'] as const;
const pct = (x: number) => `${Math.round(x * 100)}%`;

export function JevSettingsCard() {
  const t = useTranslations('DeskJev');
  const id = useId();
  const [s, setS] = useState<JudgeSettings | null>(null);
  const [configured, setConfigured] = useState(true);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await fetch('/api/desk/judge/settings');
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as {
        settings: JudgeSettings;
        configured: boolean;
      };
      setS(body.settings);
      setConfigured(body.configured);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (failed)
    return (
      <Card>
        <CardContent className="flex flex-wrap items-center gap-3 text-sm">
          <p className="text-destructive">{t('loadFailed')}</p>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            {t('retry')}
          </Button>
        </CardContent>
      </Card>
    );
  if (!s) return null;

  const save = async (next: JudgeSettings, resetDemotions = false) => {
    setBusy(true);
    try {
      const res = await fetch('/api/desk/judge/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: next.enabled,
          mode: next.mode,
          strongMin: next.strongMin,
          possibleMin: next.possibleMin,
          marginMin: next.marginMin,
          targetPrecision: next.targetPrecision,
          thresholds: next.thresholds,
          resetDemotions,
          expectedUpdatedAt: next.updatedAt,
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        settings?: JudgeSettings;
        code?: string;
      } | null;
      if (res.ok && body?.settings) {
        setS(body.settings);
        toast.success(t('saved'));
      } else if (body?.code === 'STALE') {
        toast.error(t('stale'));
        void load();
      } else {
        toast.error(t('saveFailed'));
      }
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card>
      <CardContent className="space-y-4 text-sm">
        <div>
          <h2 className="text-foreground text-base font-semibold">
            {t('title')}
          </h2>
          <p className="text-muted-foreground">{t('intro')}</p>
          {!configured && (
            <p className="text-warning mt-1 text-xs">{t('notConfigured')}</p>
          )}
        </div>
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <Label htmlFor={`${id}-enabled`}>{t('enabled')}</Label>
            <p className="text-muted-foreground text-xs">{t('enabledHint')}</p>
          </div>
          <Switch
            id={`${id}-enabled`}
            checked={s.enabled}
            onCheckedChange={(v) => setS({ ...s, enabled: !!v })}
          />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor={`${id}-mode`}>{t('mode')}</Label>
          <Select
            value={s.mode}
            disabled={!s.enabled}
            onValueChange={(v) =>
              (v === 'shadow' || v === 'live') && setS({ ...s, mode: v })
            }
          >
            <SelectTrigger id={`${id}-mode`} className="w-full">
              <SelectValue>
                {s.mode === 'live' ? t('modeLive') : t('modeShadow')}
              </SelectValue>
            </SelectTrigger>
            <SelectContent>
              {MODES.map((m) => (
                <SelectItem key={m} value={m}>
                  {m === 'live' ? t('modeLive') : t('modeShadow')}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1">
          <p className="text-foreground font-medium">{t('bands')}</p>
          <p className="text-muted-foreground text-xs">
            {t('bandsValue', {
              strong: pct(s.strongMin),
              margin: pct(s.marginMin),
              possible: pct(s.possibleMin),
              target: pct(s.targetPrecision),
            })}
          </p>
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-muted-foreground text-xs">
              {t('demoted', { count: s.demoted.length })}
            </p>
            {s.demoted.length > 0 && (
              <Button
                variant="outline"
                size="sm"
                disabled={busy}
                onClick={() => void save(s, true)}
              >
                {t('resetDemotions')}
              </Button>
            )}
          </div>
        </div>
        <Button disabled={busy} onClick={() => void save(s)}>
          {t('save')}
        </Button>
      </CardContent>
    </Card>
  );
}
