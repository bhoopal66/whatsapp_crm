'use client';

/**
 * Jev's re-scan hints on one document's files (J9, migration 386):
 * "v3 looks like a re-scan of v2", its band, and — for who may change the
 * case — Yes / No, which is what Jev's precision is measured on. Advice
 * only: nothing here changes a file.
 */
import { useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Button } from '@/components/ui/button';
import type { CaseFileView } from '@/lib/case-files/view';
import type { FileRescan, RescanDecision } from '@/lib/desk/rescans';
import { cn } from '@/lib/utils';

const BAND_TONE = {
  strong: 'bg-success-soft text-success',
  possible: 'bg-info-soft text-info',
} as const;

/**
 * POST the answer: its HTTP status (0 when it never arrived). Never
 * throws.
 */
export async function sendRescanDecision(
  caseId: string,
  hint: FileRescan,
  decision: RescanDecision
): Promise<number> {
  try {
    const res = await fetch(
      `/api/desk/cases/${encodeURIComponent(caseId)}/rescans`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          fileId: hint.fileId,
          comparedFileId: hint.comparedFileId,
          decision,
        }),
      }
    );
    return res.status;
  } catch {
    return 0;
  }
}

export function RescanHints({
  caseId,
  hints,
  files,
  canAnswer,
  onAnswered,
  send = sendRescanDecision,
}: {
  caseId: string;
  hints: FileRescan[];
  /** The document's files, to name the version a hint is about. */
  files: CaseFileView[];
  canAnswer: boolean;
  onAnswered: () => void;
  send?: typeof sendRescanDecision;
}) {
  const t = useTranslations('CaseFiles.rescan');
  const [busy, setBusy] = useState<string | null>(null);
  // A ref, not state: a second click before the re-render must see it.
  const sending = useRef(false);
  if (hints.length === 0) return null;
  const versionOf = (id: string) =>
    files.find((f) => f.id === id)?.version ?? null;

  const answer = async (hint: FileRescan, decision: RescanDecision) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(`${hint.fileId}:${hint.comparedFileId}`);
    const status = await send(caseId, hint, decision);
    sending.current = false;
    setBusy(null);
    if (status >= 200 && status < 300) return onAnswered();
    // Trying again cannot help: say why, and re-read (404: the hint is no
    // longer shown, e.g. the bank was switched back to shadow).
    if (status === 403) return void toast.error(t('notAllowed'));
    if (status === 404) {
      toast.error(t('gone'));
      return onAnswered();
    }
    toast.error(t('saveFailed'));
  };

  return (
    <ul className="space-y-1">
      {hints.map((h) => {
        const key = `${h.fileId}:${h.comparedFileId}`;
        const v = versionOf(h.fileId);
        // Both versions from the list on screen, so they always agree.
        const earlier = versionOf(h.comparedFileId) ?? h.comparedVersion;
        return (
          <li
            key={key}
            className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs"
          >
            <span>
              {v !== null && earlier !== null
                ? t('hint', { version: v, earlier })
                : t('hintUnnamed')}
            </span>
            <span
              className={cn(
                'rounded-full px-2 py-0.5 font-medium',
                BAND_TONE[h.band]
              )}
            >
              {t(`bands.${h.band}`)}
            </span>
            {h.decision && (
              <span className="text-muted-foreground">
                {t(h.decision === 'yes' ? 'saidYes' : 'saidNo')}
              </span>
            )}
            {canAnswer && (
              <span className="inline-flex gap-1">
                {(['yes', 'no'] as const).map((d) => (
                  <Button
                    key={d}
                    size="sm"
                    variant={h.decision === d ? 'secondary' : 'ghost'}
                    aria-pressed={h.decision === d}
                    disabled={busy !== null}
                    onClick={() => void answer(h, d)}
                  >
                    {t(d === 'yes' ? 'yes' : 'no')}
                  </Button>
                ))}
              </span>
            )}
          </li>
        );
      })}
    </ul>
  );
}
