'use client';

/**
 * Customer document reading settings (migration 386). Every member sees
 * them; owners and admins change them. All off by default: reading new
 * documents, AI vision for unclear ones, and image enhancement (with its
 * creativity and enlargement pre-filled for documents). Below the
 * switches, what this server can do: Jev, an AI key, the enhancement
 * sidecar, the OCR language data. Loads and saves through
 * /api/doc-reading/settings, version-checked (409: reload).
 */
import { useCallback, useEffect, useId, useState } from 'react';
import { useTranslations } from 'next-intl';
import { CheckCircle2, CircleSlash } from 'lucide-react';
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
import { useCan } from '@/hooks/use-can';
import {
  CREATIVITY_MAX,
  CREATIVITY_MIN,
  ENHANCE_FACTORS,
  parseSettingsResponse,
  settingsFromRow,
  type DocReadingCapabilities,
  type DocReadingSettings,
} from '@/lib/doc-reading/settings';
import { cn } from '@/lib/utils';

const LEVELS = Array.from(
  { length: CREATIVITY_MAX - CREATIVITY_MIN + 1 },
  (_, i) => CREATIVITY_MIN + i
);

export function DocReadingSettingsCard({ className }: { className?: string }) {
  const t = useTranslations('DocReading.settings');
  const id = useId();
  const canEdit = useCan('edit-settings');
  const [s, setS] = useState<DocReadingSettings | null>(null);
  const [caps, setCaps] = useState<DocReadingCapabilities | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setFailed(false);
    try {
      const res = await fetch('/api/doc-reading/settings', {
        cache: 'no-store',
      });
      if (!res.ok) throw new Error(String(res.status));
      const parsed = parseSettingsResponse(await res.json());
      if (!parsed) throw new Error('shape');
      setS(parsed.settings);
      setCaps(parsed.capabilities);
    } catch {
      setFailed(true);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (failed)
    return (
      <Card className={className}>
        <CardContent className="flex flex-wrap items-center gap-3 text-sm">
          <p className="text-destructive">{t('loadFailed')}</p>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            {t('retry')}
          </Button>
        </CardContent>
      </Card>
    );
  if (!s || !caps) return null;

  const readOnly = !canEdit;
  const set = <K extends keyof DocReadingSettings>(
    k: K,
    v: DocReadingSettings[K]
  ) => setS({ ...s, [k]: v });

  const save = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/doc-reading/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          enabled: s.enabled,
          aiVision: s.aiVision,
          enhance: s.enhance,
          creativity: s.creativity,
          factor: s.factor,
          expectedUpdatedAt: s.updatedAt,
        }),
      });
      const body = (await res.json().catch(() => null)) as {
        settings?: unknown;
        code?: string;
      } | null;
      if (res.ok && body?.settings) {
        // The PUT answers the row in the API's shape already.
        const next = body.settings as Partial<DocReadingSettings>;
        setS(
          typeof next.enabled === 'boolean'
            ? (next as DocReadingSettings)
            : settingsFromRow(body.settings)
        );
        toast.success(t('saved'));
      } else if (body?.code === 'STALE') {
        toast.error(t('stale'));
        void load();
      } else if (body?.code === 'INVALID') {
        toast.error(t('invalid'));
      } else {
        toast.error(t('saveFailed'));
      }
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  const toggle = (
    key: 'enabled' | 'aiVision' | 'enhance',
    label: string,
    hint: string
  ) => (
    <div className="flex items-start justify-between gap-3">
      <div className="min-w-0">
        <Label htmlFor={`${id}-${key}`}>{label}</Label>
        <p className="text-muted-foreground text-xs">{hint}</p>
      </div>
      <Switch
        id={`${id}-${key}`}
        checked={s[key]}
        disabled={readOnly || (key !== 'enabled' && !s.enabled)}
        onCheckedChange={(v) => set(key, !!v)}
      />
    </div>
  );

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
    <Card className={className}>
      <CardContent className="space-y-4 text-sm">
        <div>
          <h2 className="text-foreground text-base font-semibold">
            {t('title')}
          </h2>
          <p className="text-muted-foreground">{t('hint')}</p>
          {readOnly && (
            <p className="text-muted-foreground mt-1 text-xs">
              {t('readOnly')}
            </p>
          )}
        </div>
        {toggle(
          'enabled',
          `${t('enabled')} · ${s.enabled ? t('on') : t('off')}`,
          t('enabledHint')
        )}
        <div className="space-y-3 border-s ps-3">
          {toggle('aiVision', t('aiVision'), t('aiVisionHint'))}
          {toggle('enhance', t('enhance'), t('enhanceHint'))}
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-creativity`}>{t('creativity')}</Label>
              <Select
                value={String(s.creativity)}
                disabled={readOnly || !s.enabled || !s.enhance}
                onValueChange={(v) =>
                  typeof v === 'string' && set('creativity', Number(v))
                }
              >
                <SelectTrigger id={`${id}-creativity`} className="w-full">
                  <SelectValue>{String(s.creativity)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {LEVELS.map((l) => (
                    <SelectItem key={l} value={String(l)}>
                      {String(l)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="text-muted-foreground text-xs">
                {t('creativityHint')}
              </p>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor={`${id}-factor`}>{t('factor')}</Label>
              <Select
                value={String(s.factor)}
                disabled={readOnly || !s.enabled || !s.enhance}
                onValueChange={(v) => {
                  const n = Number(v);
                  if (n === 1 || n === 2 || n === 4) set('factor', n);
                }}
              >
                <SelectTrigger id={`${id}-factor`} className="w-full">
                  <SelectValue>{t(`factor${s.factor}`)}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  {ENHANCE_FACTORS.map((f) => (
                    <SelectItem key={f} value={String(f)}>
                      {t(`factor${f}`)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
        </div>
        <div className="space-y-1.5">
          <p className="text-xs font-medium">{t('status.title')}</p>
          <ul className="space-y-1">
            {status(caps.jev, t('status.jevOn'), t('status.jevOff'))}
            {status(caps.aiKey, t('status.aiKeyOn'), t('status.aiKeyOff'))}
            {status(
              caps.enhancer,
              t('status.enhancerOn'),
              t('status.enhancerOff')
            )}
            {status(
              caps.ownLanguageData,
              t('status.ownLangOn'),
              t('status.ownLangOff')
            )}
          </ul>
        </div>
        {!readOnly && (
          <Button disabled={busy} onClick={() => void save()}>
            {t('save')}
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
