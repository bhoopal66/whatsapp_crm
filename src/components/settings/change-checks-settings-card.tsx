'use client';

/**
 * Change checker switches (migration 427). Every member sees them; owners
 * and admins turn each check on or off for this workspace. A check with
 * no stored row is on. Reads `change_check_settings` through RLS and
 * writes only through `change_check_set`. docs/change-checks.md.
 */
import { useEffect, useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useAuth } from '@/hooks/use-auth';
import { useCan } from '@/hooks/use-can';
import {
  CHANGE_CHECK_KEYS,
  type ChangeCheckKey,
} from '@/lib/change-checks/keys';
import {
  switchesFromRows,
  type ChangeCheckSwitches,
} from '@/lib/change-checks/settings';
import { createClient } from '@/lib/supabase/client';

export function ChangeChecksSettingsCard({
  className,
}: {
  className?: string;
}) {
  const t = useTranslations('ChangeChecks.settings');
  const id = useId();
  const { accountId } = useAuth();
  const canEdit = useCan('edit-settings');
  const [switches, setSwitches] = useState<ChangeCheckSwitches | null>(null);
  const [failed, setFailed] = useState(false);
  const [saving, setSaving] = useState<ChangeCheckKey | null>(null);

  // Retry bumps `attempt`; the effect sets state only in the query's
  // callback, never synchronously.
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!accountId) return;
    let cancelled = false;
    createClient()
      .from('change_check_settings')
      .select('check_key, enabled')
      .eq('account_id', accountId)
      .then(({ data, error }) => {
        if (cancelled) return;
        if (error) {
          console.error('[ChangeChecksSettingsCard] load error:', error);
          setSwitches(null);
          setFailed(true);
          return;
        }
        setSwitches(switchesFromRows(data));
        setFailed(false);
      });
    return () => {
      cancelled = true;
    };
  }, [accountId, attempt]);

  if (failed)
    return (
      <Card className={className}>
        <CardContent className="flex flex-wrap items-center gap-3 text-sm">
          <p className="text-destructive">{t('loadFailed')}</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setAttempt((a) => a + 1)}
          >
            {t('retry')}
          </Button>
        </CardContent>
      </Card>
    );
  if (!switches) return null;

  const change = async (key: ChangeCheckKey, enabled: boolean) => {
    setSaving(key);
    const { error } = await createClient().rpc('change_check_set', {
      p_key: key,
      p_enabled: enabled,
    });
    setSaving(null);
    if (error) {
      console.error('[ChangeChecksSettingsCard] save error:', error);
      toast.error(t('saveFailed'));
      return;
    }
    setSwitches((s) => s && { ...s, [key]: enabled });
    toast.success(enabled ? t('turnedOn') : t('turnedOff'));
  };

  return (
    <Card className={className}>
      <CardContent className="space-y-4 text-sm">
        <div>
          <h2 className="text-foreground text-base font-semibold">
            {t('title')}
          </h2>
          <p className="text-muted-foreground">{t('hint')}</p>
          {!canEdit && (
            <p className="text-muted-foreground mt-1 text-xs">
              {t('readOnly')}
            </p>
          )}
        </div>
        {CHANGE_CHECK_KEYS.map((key) => (
          <div key={key} className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <Label htmlFor={`${id}-${key}`}>{t(`checks.${key}.label`)}</Label>
              <p className="text-muted-foreground text-xs">
                {t(`checks.${key}.hint`)}
              </p>
            </div>
            <Switch
              id={`${id}-${key}`}
              checked={switches[key]}
              disabled={!canEdit || saving !== null}
              onCheckedChange={(v) => void change(key, !!v)}
            />
          </div>
        ))}
      </CardContent>
    </Card>
  );
}
