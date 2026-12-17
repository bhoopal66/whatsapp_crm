'use client';

/**
 * The words about approved cases that are not funded (migration 451): the
 * reminder to the person responsible, or the message to the customer.
 * Saved by itself through staff_alert_unfunded_text_save, not with the
 * card's settings: new words count from the next message.
 */
import { useState } from 'react';
import { useTranslations } from 'next-intl';

import { useAuth } from '@/hooks/use-auth';
import { toSubmitSample } from '@/lib/staff-alerts/to-submit-message';
import {
  UNFUNDED_CUSTOMER_PLACEHOLDERS,
  UNFUNDED_CUSTOMER_TEXT,
  UNFUNDED_CUSTOMER_TEXT_MAX,
  UNFUNDED_STAFF_PLACEHOLDERS,
  UNFUNDED_STAFF_TEXT,
  UNFUNDED_STAFF_TEXT_MAX,
  unfundedCustomerText,
  unfundedCustomerTextProblem,
  unfundedStaffMessages,
  unfundedStaffTextProblem,
} from '@/lib/staff-alerts/unfunded-message';
import { createClient } from '@/lib/supabase/client';

import { WhatsAppBold } from './to-submit-text-dialog';
import { WordingDialog } from './wording-dialog';

export type UnfundedWording = 'staff' | 'customer';

export function UnfundedTextDialog({
  which,
  saved,
  onClose,
  onSaved,
}: {
  which: UnfundedWording;
  /** The workspace's own words; null: the built-in ones. */
  saved: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useTranslations('StaffAlerts.unfunded');
  const tCard = useTranslations('StaffAlerts.toSubmit');
  const { profile, accountId } = useAuth();
  const [now] = useState(() => new Date());
  const staff = which === 'staff';
  const max = staff ? UNFUNDED_STAFF_TEXT_MAX : UNFUNDED_CUSTOMER_TEXT_MAX;

  const messages = (text: string) =>
    staff
      ? unfundedStaffMessages({
          accountId: accountId ?? '',
          fullName: profile?.full_name ?? null,
          cases: toSubmitSample(now),
          now,
          appUrl: window.location.origin,
          text,
        }).map((part) => part.text)
      : [
          unfundedCustomerText(
            {
              contact_name: 'Ahmed Khan',
              company: 'Sample Trading LLC',
              bank: 'Sample Bank',
              product: 'Bank account',
            },
            text
          ),
        ];

  return (
    <WordingDialog
      title={t(`wording.${which}.title`)}
      description={t(`wording.${which}.description`)}
      standard={staff ? UNFUNDED_STAFF_TEXT : UNFUNDED_CUSTOMER_TEXT}
      saved={saved}
      max={max}
      rows={8}
      placeholders={(staff
        ? UNFUNDED_STAFF_PLACEHOLDERS
        : UNFUNDED_CUSTOMER_PLACEHOLDERS
      ).map((key) => ({ key, hint: t(`wording.${which}.hints.${key}`) }))}
      problem={(text) => {
        const found = (
          staff ? unfundedStaffTextProblem : unfundedCustomerTextProblem
        )(text);
        return (
          found &&
          tCard(`wording.problems.${found.problem}`, {
            max,
            token:
              found.problem === 'unknown'
                ? `{${found.placeholder}}`
                : '{cases}',
          })
        );
      }}
      preview={(text) => (
        <>
          <div className="bg-card-2 space-y-2 rounded-lg p-3">
            {messages(text).map((message, i) => (
              <p
                key={i}
                dir="auto"
                className="bg-wa-bubble-out max-w-md rounded-lg px-3 py-2 text-sm break-words whitespace-pre-wrap"
              >
                <WhatsAppBold text={message} />
              </p>
            ))}
          </div>
          <p className="text-muted-foreground text-xs">
            {staff ? tCard('wording.previewHint') : t('wording.previewHint')}
          </p>
        </>
      )}
      onSave={async (own) => {
        const { error } = await createClient().rpc(
          'staff_alert_unfunded_text_save',
          { p_which: which, p_text: own }
        );
        if (!error) onSaved();
        return !error;
      }}
      onClose={onClose}
    />
  );
}
