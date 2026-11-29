'use client';

// Settings → Phone system → Call transcripts (migration 335,
// docs/call-transcripts.md). Owners and admins switch the workspace's
// transcripts on or off; the speech-to-text service itself is the
// operator's (CALL_TRANSCRIBE_URL), and until it is set up the card says
// the switch does nothing yet.

import { FileText, Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { Switch } from '@/components/ui/switch';

interface Loaded {
  enabled: boolean;
  available: boolean;
  configured: boolean;
}

export function TranscriptsCard() {
  const t = useTranslations('Settings.phoneSystem.transcripts');
  const [state, setState] = useState<Loaded | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    fetch('/api/pbx/transcripts', { cache: 'no-store' })
      .then((r) => (r.ok ? r.json() : null))
      .then((b: Loaded | null) => {
        if (live && b) setState(b);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  if (!state) return null;

  const change = async (enabled: boolean) => {
    setBusy(true);
    try {
      const res = await fetch('/api/pbx/transcripts', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      });
      if (!res.ok) throw new Error(String(res.status));
      const body = (await res.json()) as { enabled: boolean };
      setState((s) => (s ? { ...s, enabled: body.enabled } : s));
      toast.success(t(body.enabled ? 'switchedOn' : 'switchedOff'));
    } catch {
      toast.error(t('saveFailed'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="border-border bg-card min-w-0 rounded-xl border p-4">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-foreground flex items-center gap-2 text-base font-semibold">
            <FileText className="text-muted-foreground size-4" aria-hidden />
            {t('title')}
          </h3>
          <p className="text-muted-foreground mt-1 text-sm">{t('hint')}</p>
        </div>
        <div className="flex items-center gap-2">
          {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
          <Switch
            checked={state.enabled}
            disabled={busy || !state.available}
            onCheckedChange={(v) => void change(v)}
            aria-label={t('title')}
          />
        </div>
      </div>
      {!state.available ? (
        <p className="text-warning mt-2 text-xs">{t('needsMigration')}</p>
      ) : !state.configured ? (
        <p className="text-warning mt-2 text-xs">{t('notConfigured')}</p>
      ) : null}
      <p className="text-muted-foreground mt-2 text-xs">{t('privacy')}</p>
    </section>
  );
}
