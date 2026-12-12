'use client';

// The second step of "Add person" (create-member-dialog.tsx): who was
// added, the login details to hand over when a login was made, and how
// each follow-up went. Its own component so it renders outside the
// dialog's portal in a node test.

import { useEffect, useRef, type ReactNode } from 'react';
import { useTranslations } from 'next-intl';
import { AlertTriangle, CheckCircle2, Copy } from 'lucide-react';

import { Button } from '@/components/ui/button';
import type { Department } from '@/lib/auth/departments';
import {
  loginDetailsText,
  type FollowUpResults,
  type LoginDetails,
} from '@/lib/settings/add-person';

export interface AddPersonResultProps {
  name: string;
  /** False when an existing login was added: no password to show. */
  created: boolean;
  login: LoginDetails;
  followUps: FollowUpResults;
  department: Department;
  onCopy: (text: string) => void;
}

export function AddPersonResult({
  name,
  created,
  login,
  followUps,
  department,
  onCopy,
}: AddPersonResultProps) {
  const t = useTranslations('Settings.createMember');
  const tDept = useTranslations('Settings.departments');

  // The form this replaces held the focus (its submit button) and is
  // gone: without this a screen reader hears nothing of the outcome.
  const titleRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    titleRef.current?.focus();
  }, []);

  const labels = {
    signInPage: t('signInPage'),
    email: t('emailLabel'),
    password: t('passwordLabel'),
  };

  return (
    <div className="space-y-4">
      <p
        ref={titleRef}
        tabIndex={-1}
        className="text-popover-foreground text-base font-medium break-words outline-none"
      >
        {t('resultTitle', { name })}
      </p>

      {created ? (
        <div className="space-y-3">
          <div className="border-border bg-card-2 space-y-2 rounded-lg border p-3">
            <p className="text-sm font-medium">{t('loginDetails')}</p>
            <dl className="space-y-1.5 text-sm">
              {(
                [
                  [labels.signInPage, login.signInUrl],
                  [labels.email, login.email],
                  [labels.password, login.password],
                ] as const
              ).map(([label, value], i) => (
                <div key={label} className="flex flex-wrap gap-x-2">
                  <dt className="text-muted-foreground">{label}</dt>
                  <dd
                    dir="ltr"
                    className={
                      i === 2 ? 'font-mono break-all' : 'min-w-0 break-all'
                    }
                  >
                    {value}
                  </dd>
                </div>
              ))}
            </dl>
            <Button
              type="button"
              variant="outline"
              className="w-full"
              onClick={() => onCopy(loginDetailsText(login, labels))}
            >
              <Copy className="size-4" />
              {t('copyLoginDetails')}
            </Button>
          </div>
          <p className="text-muted-foreground text-xs">{t('noEmailSent')}</p>
        </div>
      ) : (
        <p className="text-muted-foreground text-sm">{t('existingLogin')}</p>
      )}

      {followUps.department !== 'notNeeded' ||
      followUps.team !== 'notNeeded' ||
      followUps.whatsapp !== 'notNeeded' ? (
        <ul className="space-y-1.5 text-sm">
          {followUps.team === 'done' ? (
            <Line ok>{t('teamDone', { team: followUps.teamName ?? '' })}</Line>
          ) : followUps.team === 'failed' ? (
            <Line>{t('teamFailed')}</Line>
          ) : null}
          {followUps.department === 'done' ? (
            <Line ok>
              {t('departmentDone', {
                department: tDept(`names.${department}`),
              })}
            </Line>
          ) : followUps.department === 'failed' ? (
            <Line>{t('departmentFailed')}</Line>
          ) : null}
          {followUps.whatsapp === 'done' ? (
            <Line ok>{t('whatsappDone')}</Line>
          ) : followUps.whatsapp === 'failed' ? (
            <Line>{t('whatsappFailed')}</Line>
          ) : null}
        </ul>
      ) : null}
    </div>
  );
}

function Line({ ok, children }: { ok?: boolean; children: ReactNode }) {
  return (
    <li
      className={
        ok
          ? 'text-success flex items-start gap-2'
          : 'border-warning/30 bg-warning-soft text-warning flex items-start gap-2 rounded-lg border px-3 py-2'
      }
    >
      {ok ? (
        <CheckCircle2 className="mt-0.5 size-4 shrink-0" />
      ) : (
        <AlertTriangle className="mt-0.5 size-4 shrink-0" />
      )}
      <span>{children}</span>
    </li>
  );
}
