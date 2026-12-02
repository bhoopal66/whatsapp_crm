'use client';

/**
 * Conversion chance settings (migration 387): one switch, off by default,
 * and whether this server can run checks (the model sidecar, an OpenAI
 * key). Every member sees it; owners and admins change it. Saves through
 * /api/conversion/settings, version-checked (409: reload).
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { CheckCircle2, CircleSlash, Gauge, Loader2 } from 'lucide-react';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { useCan } from '@/hooks/use-can';
import {
  conversionSettingsFromRow,
  parseConversionSettingsResponse,
  type ConversionCapabilities,
  type ConversionSettings,
} from '@/lib/conversion/settings';
import { cn } from '@/lib/utils';

export function ConversionSettingsCard() {
  const t = useTranslations('ConversionChance.settings');
  const id = useId();
  const canEdit = useCan('edit-settings');
  const [saved, setSaved] = useState<ConversionSettings | null>(null);
  const [enabled, setEnabled] = useState(false);
  const [caps, setCaps] = useState<ConversionCapabilities | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await fetch('/api/conversion/settings', {
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(String(res.status));
      const parsed = parseConversionSettingsResponse(await res.json());
      if (!parsed) throw new Error('shape');
      setSaved(parsed.settings);
      setEnabled(parsed.settings.enabled);
      setCaps(parsed.capabilities);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = async () => {
    if (!saved) return;
    setBusy(true);
    try {
      const res = await fetch('/api/conversion/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled,
          expectedUpdatedAt: saved.updatedAt,
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        settings?: unknown;
        code?: string;
      } | null;
      if (res.ok && body?.settings) {
        const next = body.settings as Partial<ConversionSettings>;
        const s =
          typeof next.enabled === 'boolean' && 'updatedAt' in next
            ? (next as ConversionSettings)
            : conversionSettingsFromRow(body.settings);
        setSaved(s);
        setEnabled(s.enabled);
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

  const status = (ok: boolean, on: string, off: string) => (
    <li className="flex items-start gap-2 text-xs">
      {ok ? (
        <CheckCircle2
          className="text-success mt-px size-4 shrink-0"
          aria-hidden
        />
      ) : (
        <CircleSlash
          className="text-muted-foreground mt-px size-4 shrink-0"
          aria-hidden
        />
      )}
      <span className={cn(!ok && 'text-muted-foreground')}>
        {ok ? on : off}
      </span>
    </li>
  );

  return (
    <Card>
      <CardHeader className="space-y-1">
        <CardTitle className="text-foreground flex items-center gap-2">
          <Gauge className="text-primary size-4" aria-hidden />
          <span>{t('title')}</span>
        </CardTitle>
        <CardDescription className="text-muted-foreground">
          {t('description')}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {failed ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-destructive">{t('loadFailed')}</p>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              {t('retry')}
            </Button>
          </div>
        ) : !saved || !caps ? (
          <div className="bg-muted h-10 animate-pulse rounded" />
        ) : (
          <>
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <Label htmlFor={`${id}-enabled`}>
                  {`${t('enabled')} · ${enabled ? t('on') : t('off')}`}
                </Label>
                <p className="text-muted-foreground text-xs">
                  {t('enabledHint')}
                </p>
                {!canEdit && (
                  <p className="text-muted-foreground mt-1 text-xs">
                    {t('readOnly')}
                  </p>
                )}
              </div>
              <Switch
                id={`${id}-enabled`}
                checked={enabled}
                disabled={!canEdit || busy}
                onCheckedChange={(v) => setEnabled(!!v)}
              />
            </div>
            <div className="space-y-1.5">
              <p className="text-xs font-medium">{t('status.title')}</p>
              <ul className="space-y-1">
                {status(
                  caps.configured,
                  t('status.serverOn'),
                  t('status.serverOff')
                )}
                {status(caps.openAiKey, t('status.keyOn'), t('status.keyOff'))}
              </ul>
            </div>
            {canEdit && (
              <div className="flex justify-end">
                <Button
                  onClick={() => void save()}
                  disabled={busy || enabled === saved.enabled}
                >
                  {busy && <Loader2 className="size-4 animate-spin" />}
                  {t('save')}
                </Button>
              </div>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
