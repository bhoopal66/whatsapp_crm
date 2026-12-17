'use client';

/**
 * The wording of one To submit summary (migration 442): the workspace's
 * own text around the list of cases, or the built-in one, with a preview.
 * Saved by itself through staff_alert_to_submit_text_save, not with the
 * card's settings: new words count from the next summary, today's too.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import type { ToSubmitStep } from '@/lib/staff-alerts/to-submit';
import {
  TO_SUBMIT_PLACEHOLDERS,
  TO_SUBMIT_TEXT,
  TO_SUBMIT_TEXT_MAX,
  toSubmitMessages,
  toSubmitSample,
  toSubmitTextProblem,
} from '@/lib/staff-alerts/to-submit-message';
import { createClient } from '@/lib/supabase/client';

import { WordingDialog } from './wording-dialog';

export function ToSubmitTextDialog({
  step,
  over,
  saved,
  onClose,
  onSaved,
}: {
  step: ToSubmitStep;
  /** The step's limit: hours for a coordinator, days for a chosen person. */
  over: number;
  /** The workspace's own wording; null: the built-in one. */
  saved: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations('StaffAlerts.toSubmit');
  const { profile, accountId } = useAuth();
  const [now] = useState(() => new Date());

  const preview = (text: string) => (
    <>
      <div className="bg-card-2 space-y-2 rounded-lg p-3">
        {toSubmitMessages({
          accountId: accountId ?? '',
          step,
          over,
          fullName: profile?.full_name ?? null,
          cases: toSubmitSample(now),
          now,
          appUrl: window.location.origin,
          text,
        }).map((part, i) => (
          <p
            key={i}
            dir="auto"
            className="bg-wa-bubble-out max-w-md rounded-lg px-3 py-2 text-sm break-words whitespace-pre-wrap"
          >
            <WhatsAppBold text={part.text} />
          </p>
        ))}
      </div>
      <p className="text-muted-foreground text-xs">
        {t('wording.previewHint')}
      </p>
    </>
  );

  return (
    <WordingDialog
      title={t(`wording.title.${step}`)}
      description={t('wording.description')}
      standard={TO_SUBMIT_TEXT[step]}
      saved={saved}
      max={TO_SUBMIT_TEXT_MAX}
      rows={7}
      placeholders={TO_SUBMIT_PLACEHOLDERS.map((key) => ({
        key,
        hint: t(`wording.hints.${key}`),
      }))}
      problem={(text) => {
        const found = toSubmitTextProblem(text);
        return (
          found &&
          t(`wording.problems.${found.problem}`, {
            max: TO_SUBMIT_TEXT_MAX,
            token:
              found.problem === 'unknown'
                ? `{${found.placeholder}}`
                : '{cases}',
          })
        );
      }}
      preview={preview}
      onSave={async (own) => {
        const { error } = await createClient().rpc(
          'staff_alert_to_submit_text_save',
          { p_step: step, p_text: own }
        );
        if (!error) onSaved();
        return !error;
      }}
      onClose={onClose}
    />
  );
}

/** `*words*` in bold and `_words_` in italics, as WhatsApp shows them. */
export function WhatsAppBold({ text }: { text: string }) {
  return text.split(/(\*[^*\n]+\*|(?<!\w)_[^_\n]+_(?!\w))/).map((s, i) => {
    if (i % 2 === 0) return s;
    const Tag = s[0] === '*' ? 'strong' : 'em';
    return <Tag key={i}>{s.slice(1, -1)}</Tag>;
  });
}
