'use client';

// ============================================================
// A deal's qualification checklist (migration 478) in the deal form:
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
  isQualificationStatus,
  qualificationScore,
  type QualificationCriterion,
} from '@/lib/pipelines/qualification';
import {
  clearQualification,
  inTurn,
  loadQualification,
  noteToSave,
  saveQualificationNote,
  saveQualificationStatus,
  withStored,
  type QualificationChecklist,
  type QualificationSave,
} from '@/lib/pipelines/qualification-store';
import { createClient } from '@/lib/supabase/client';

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

  const [list, setList] = useState<QualificationChecklist | 'failed' | null>(
    null
  );
  const [attempt, setAttempt] = useState(0);
  // The last note sent for a criterion, until its answer is here.
  const sent = useRef(new Map<QualificationCriterion, string>());
  const [saving, setSaving] = useState<ReadonlySet<QualificationCriterion>>(
    () => new Set()
  );

  useEffect(() => {
    let live = true;
    void inTurn(dealId, () => loadQualification(supabase, dealId)).then(
      (read) => {
        if (live) setList(read);
      }
    );
    return () => {
      live = false;
    };
  }, [supabase, dealId, attempt]);

  const change = (
    next: (list: QualificationChecklist) => QualificationChecklist
  ) => setList((prev) => (prev && prev !== 'failed' ? next(prev) : prev));

  // Never dropped, and in the order they were made. The screen follows
  // what each save left stored (no reread of the others), so a note
  // being typed elsewhere is never overwritten.
  const save = async (
    criterion: QualificationCriterion,
    what: 'status' | 'note',
    write: () => Promise<QualificationSave>
  ) => {
    const { ok, stored } = await inTurn(dealId, write).catch(
      (): QualificationSave => ({ ok: false })
    );
    if (!ok) toast.error(t('saveFailed'));
    if (stored !== undefined)
      change((prev) => withStored(prev, criterion, stored, what));
  };

  const pickStatus = async (
    criterion: QualificationCriterion,
    value: string
  ) => {
    if (!accountId) return;
    const mark = (on: boolean) =>
      setSaving((prev) => {
        const next = new Set(prev);
        if (on) next.add(criterion);
        else next.delete(criterion);
        return next;
      });
    mark(true);
    await save(criterion, 'status', () =>
      isQualificationStatus(value)
        ? saveQualificationStatus(supabase, {
            dealId,
            accountId,
            criterion,
            status: value,
          })
        : clearQualification(supabase, { dealId, criterion })
    );
    mark(false);
  };

  const loaded = list && list !== 'failed' ? list : null;

  const leaveNote = async (criterion: QualificationCriterion) => {
    const note =
      loaded && noteToSave(loaded, criterion, sent.current.get(criterion));
    if (note === null) return;
    sent.current.set(criterion, note);
    await save(criterion, 'note', () =>
      saveQualificationNote(supabase, { dealId, criterion, note })
    );
    if (sent.current.get(criterion) === note) sent.current.delete(criterion);
  };

  const body =
    list === null ? (
      <div className="bg-muted h-8 animate-pulse rounded" aria-hidden />
    ) : list === 'failed' ? (
      <FailedLine
        onRetry={() => {
          setList(null);
          setAttempt((n) => n + 1);
        }}
      />
    ) : (
      <ul className="space-y-1.5">
        {QUALIFICATION_CRITERIA.map((c) => {
          const row = list.rows[c];
          const note = list.notes[c] ?? '';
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
                  disabled={!canEdit || saving.has(c)}
                  onChange={(e) => void pickStatus(c, e.target.value)}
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
                  onChange={(e) => {
                    const typed = e.target.value;
                    change((prev) => ({
                      ...prev,
                      notes: { ...prev.notes, [c]: typed },
                    }));
                  }}
                  onBlur={() => void leaveNote(c)}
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

  // No score before the checklist is here: "0/6" would read as an answer.
  const title = loaded
    ? t('title', qualificationScore(Object.values(loaded.rows)))
    : t('label');
  return <>{frame(title, body)}</>;
}
