'use client';

// ============================================================
// Overview → Case brief: the case Assistant's brief (where it stands,
// what blocks it, the next step, the risk) on the case's front page, so
// nobody has to open the Assistant to get it.
//
// Written only when asked: each brief is an AI call on the workspace's
// key, logged, and passed through the AI transfer rule. It reads the
// case's facts only (stage, documents, timers; never the chat, notes or
// names: lib/case-assist/facts.ts) and changes nothing. Shown while the
// workspace's Assistant is on for the person (migration 323), and kept
// only in this page's memory: a new visit starts empty.
// ============================================================

import { Loader2, RefreshCw, Sparkles } from 'lucide-react';
import { useLocale, useTranslations } from 'next-intl';
import { useEffect, useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import {
  requestCaseText,
  type CaseAssistErrorKey,
} from '@/lib/case-assist/client';

interface Brief {
  caseId: string;
  text: string;
  at: Date;
}

export function CaseBriefCard({ caseId }: { caseId: string }) {
  const t = useTranslations('CaseAssist');
  const tc = useTranslations('ChatAssist');
  const locale = useLocale();
  const [usable, setUsable] = useState(false);
  const [brief, setBrief] = useState<Brief | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<CaseAssistErrorKey | null>(null);
  const caseRef = useRef(caseId);
  useEffect(() => {
    caseRef.current = caseId;
  }, [caseId]);

  useEffect(() => {
    let live = true;
    fetch('/api/assist/chat/settings')
      .then((r) => (r.ok ? r.json() : null))
      .then((s: { enabled?: boolean; canUse?: boolean } | null) => {
        if (live) setUsable(s?.enabled === true && s.canUse === true);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, []);

  if (!usable) return null;
  const current = brief?.caseId === caseId ? brief : null;

  const write = async () => {
    if (busy) return;
    const kase = caseId;
    setBusy(true);
    setError(null);
    const out = await requestCaseText(kase, { task: 'brief' }, locale);
    setBusy(false);
    // A brief for a case the page has left is not this case's.
    if (caseRef.current !== kase) return;
    if (out.ok) setBrief({ caseId: kase, text: out.text, at: new Date() });
    else setError(out.error);
  };

  return (
    <section className="bg-card flex flex-col gap-2 rounded-lg border p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          <Sparkles className="text-muted-foreground size-4" aria-hidden />
          {t('briefTitle')}
        </h2>
        {current && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void write()}
            disabled={busy}
          >
            {busy ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : (
              <RefreshCw className="size-4" aria-hidden />
            )}
            {t('briefCard.refresh')}
          </Button>
        )}
      </div>
      {current ? (
        <>
          <p className="text-sm whitespace-pre-wrap" aria-live="polite">
            {current.text}
          </p>
          <p className="text-muted-foreground text-xs">
            {t('briefCard.writtenAt', {
              time: new Intl.DateTimeFormat(locale, {
                timeStyle: 'short',
              }).format(current.at),
            })}
          </p>
        </>
      ) : (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-muted-foreground text-sm">{t('briefCard.hint')}</p>
          <Button
            size="sm"
            variant="outline"
            className="self-start sm:self-auto"
            onClick={() => void write()}
            disabled={busy}
          >
            {busy ? (
              <Loader2 className="size-4 animate-spin" aria-hidden />
            ) : (
              <Sparkles className="size-4" aria-hidden />
            )}
            {t('briefCard.write')}
          </Button>
        </div>
      )}
      {error && (
        <p className="text-destructive text-sm" role="alert">
          {error === 'notFound' ? t('errors.notFound') : tc(`errors.${error}`)}
        </p>
      )}
    </section>
  );
}
