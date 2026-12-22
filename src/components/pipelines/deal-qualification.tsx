'use client';

// ============================================================
// A deal's qualification checklist (migration 466) in the deal form:
// six criteria, each Yes / No / Unknown or not assessed, with a short
// note. A change saves at once, through the person's own row rules:
// whoever sees the deal sees the checklist; agents and up change it.
// Mounted beside the deal form's fields: no <form>, buttons are
// type="button", and Enter in a note saves the note, not the deal.
// ============================================================

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslations } from 'next-intl';
import { toast } from 'sonner';

import { Input } from '@/components/ui/input';
import { FailedLine } from '@/components/contacts/customer/failed-line';
import { useAuth } from '@/hooks/use-auth';
import { hasMinRole } from '@/lib/auth/roles';
import {
  QUALIFICATION_CRITERIA,
  QUALIFICATION_NOTE_MAX,
  QUALIFICATION_STATUSES,
  isQualificationCriterion,
  isQualificationStatus,
  qualificationScore,
  type QualificationCriterion,
  type QualificationRow,
} from '@/lib/pipelines/qualification';
import { createClient } from '@/lib/supabase/client';

type Rows = Partial<Record<QualificationCriterion, QualificationRow>>;

const SELECT_CLASS =
  'border-input bg-card dark:bg-input/30 text-foreground focus:border-primary h-8 rounded-lg border px-2 text-xs outline-none';

export function DealQualification({
  dealId,
  frame,
}: {
  dealId: string;
  frame: (title: string, body: React.ReactNode) => React.ReactNode;
}) {
  const t = useTranslations('Pipelines.qualification');
  const { accountId, profile } = useAuth();
  const supabase = useMemo(() => createClient(), []);
  const role = profile?.account_role ?? null;
  const canEdit = !!role && hasMinRole(role, 'agent');

  const [rows, setRows] = useState<Rows | 'failed' | null>(null);
  const [notes, setNotes] = useState<
    Partial<Record<QualificationCriterion, string>>
  >({});
  const [attempt, setAttempt] = useState(0);
  // Saves run one after another, never dropped: a status picked while a
  // note is saving waits its turn. The screen follows each saved row
  // (no reread), so a note being typed elsewhere is never overwritten.
  const queue = useRef<Promise<void>>(Promise.resolve());
  const [pending, setPending] = useState<Set<QualificationCriterion>>(
    () => new Set()
  );

  useEffect(() => {
    let live = true;
    void supabase
      .from('deal_qualification')
      .select('criterion, status, note')
      .eq('deal_id', dealId)
      .then(({ data, error }) => {
        if (!live) return;
        if (error) {
          setRows('failed');
          return;
        }
        const next: Rows = {};
        for (const r of (data ?? []) as QualificationRow[])
          if (
            isQualificationCriterion(r.criterion) &&
            isQualificationStatus(r.status)
          )
            next[r.criterion] = r;
        setRows(next);
        setNotes(
          Object.fromEntries(
            Object.values(next).map((r) => [r!.criterion, r!.note ?? ''])
          )
        );
      });
    return () => {
      live = false;
    };
  }, [supabase, dealId, attempt]);

  const mark = (c: QualificationCriterion, on: boolean) =>
    setPending((prev) => {
      const next = new Set(prev);
      if (on) next.add(c);
      else next.delete(c);
      return next;
    });

  const save = (
    criterion: QualificationCriterion,
    status: string,
    note: string
  ) => {
    if (!accountId) return;
    mark(criterion, true);
    queue.current = queue.current.then(async () => {
      const trimmed = note.trim().slice(0, QUALIFICATION_NOTE_MAX) || null;
      const { error } = isQualificationStatus(status)
        ? await supabase.from('deal_qualification').upsert(
            {
              deal_id: dealId,
              account_id: accountId,
              criterion,
              status,
              note: trimmed,
            },
            { onConflict: 'deal_id,criterion' }
          )
        : await supabase
            .from('deal_qualification')
            .delete()
            .eq('deal_id', dealId)
            .eq('criterion', criterion);
      mark(criterion, false);
      // A refusal leaves the saved row as it was (the select shows it)
      // and the typed note in place, to try again.
      if (error) {
        toast.error(t('saveFailed'));
        return;
      }
      setRows((prev) => {
        if (!prev || prev === 'failed') return prev;
        const next = { ...prev };
        if (isQualificationStatus(status))
          next[criterion] = { criterion, status, note: trimmed };
        else delete next[criterion];
        return next;
      });
    });
  };

  const loaded = rows && rows !== 'failed' ? rows : null;
  const score = qualificationScore(
    Object.values(loaded ?? {}) as QualificationRow[]
  );
  const body =
    rows === null ? (
      <div className="bg-muted h-8 animate-pulse rounded" aria-hidden />
    ) : rows === 'failed' ? (
      <FailedLine
        onRetry={() => {
          setRows(null);
          setAttempt((n) => n + 1);
        }}
      />
    ) : (
      <ul className="space-y-1.5">
        {QUALIFICATION_CRITERIA.map((c) => {
          const row = rows[c];
          const note = notes[c] ?? '';
          return (
            <li
              key={c}
              className="border-border bg-card-2 grid gap-1.5 rounded-lg border px-2.5 py-2 text-sm"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium">{t(`criteria.${c}`)}</span>
                <select
                  aria-label={t(`criteria.${c}`)}
                  value={row?.status ?? ''}
                  disabled={!canEdit || pending.has(c)}
                  onChange={(e) => save(c, e.target.value, note)}
                  className={SELECT_CLASS}
                >
                  <option value="">{t('notAssessed')}</option>
                  {QUALIFICATION_STATUSES.map((s) => (
                    <option key={s} value={s}>
                      {t(`statuses.${s}`)}
                    </option>
                  ))}
                </select>
              </div>
              {row && (
                <Input
                  aria-label={t('noteFor', { criterion: t(`criteria.${c}`) })}
                  value={note}
                  maxLength={QUALIFICATION_NOTE_MAX}
                  placeholder={t('notePlaceholder')}
                  disabled={!canEdit}
                  onChange={(e) => setNotes({ ...notes, [c]: e.target.value })}
                  onBlur={() => {
                    if ((row.note ?? '') !== note.trim())
                      save(c, row.status, note);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      e.currentTarget.blur();
                    }
                  }}
                  className="h-7 text-xs"
                />
              )}
            </li>
          );
        })}
      </ul>
    );

  return <>{frame(t('title', { yes: score.yes, of: score.of }), body)}</>;
}
