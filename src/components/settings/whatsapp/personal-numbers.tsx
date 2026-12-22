'use client';

import { BellRing, Smartphone, Trash2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { formatPhoneDisplay } from '@/lib/contacts/phone-format';
import {
  automationNumberName,
  automationNumberState,
} from '@/lib/staff-alerts/view';
import { channelDisplayName } from '@/lib/whatsapp/channel-management';
import {
  isStopped,
  numberPhone,
  numberState,
  statusSince,
  type NumberRow,
} from '@/lib/whatsapp/number-overview';

import { isPlainClick, settingsHref } from '../settings-nav';
import type { SettingsSection } from '../settings-sections';
import { NumberNote } from './number-note';
import { Fold, Panel, StatusPill, useWhen } from './parts';
import type { NumberHub } from './use-number-hub';

export const OWN_NUMBERS = 'wa-own-numbers';

/**
 * The staff's own WhatsApp numbers. Only the person can link theirs again
 * (Settings → Profile), so they stay out of the list and its problems: an
 * admin sees how they are doing, and can take one out.
 */
export function PersonalNumbers({
  hub,
  numbers,
  onRemove,
}: {
  hub: NumberHub;
  numbers: readonly NumberRow[];
  onRemove: (row: NumberRow) => void;
}) {
  const t = useTranslations('Settings.waHub.personal');
  const tHub = useTranslations('Settings.waHub');
  const tNumbers = useTranslations('Settings.numbers');
  const when = useWhen();
  const rows = numbers.map((row) => ({
    row,
    state: numberState(row, hub.checks[row.id]),
    since: statusSince(row, hub.checks[row.id]),
  }));
  const off = rows.filter(({ state }) => isStopped(state)).length;

  return (
    <Fold
      id={OWN_NUMBERS}
      icon={Smartphone}
      title={t('title')}
      hint={
        off === 0
          ? t('allLinked', { count: rows.length })
          : t('someOff', { linked: rows.length - off, off })
      }
    >
      <p className="text-muted-foreground max-w-[75ch] text-sm">{t('body')}</p>
      <ul className="divide-border mt-3 divide-y">
        {rows.map(({ row, state, since }) => {
          // Without the member list nobody can be called a former member.
          const owner = hub.membersLoaded
            ? hub.nameOf(row.user_id ?? '')
            : null;
          const phone = numberPhone(row, hub.checks[row.id]);
          return (
            <li
              key={row.id}
              className="flex flex-wrap items-center gap-x-4 gap-y-1.5 py-2.5"
            >
              <span className="min-w-0 flex-1 basis-44">
                {owner ? (
                  <span className="text-foreground block truncate text-sm font-medium">
                    {owner}
                  </span>
                ) : null}
                {phone ? (
                  <bdi
                    dir="ltr"
                    className="text-muted-foreground block text-xs tabular-nums"
                  >
                    {formatPhoneDisplay(phone)}
                  </bdi>
                ) : null}
              </span>
              <span className="flex items-center gap-2">
                <StatusPill state={state} />
                {since ? (
                  <span className="text-muted-foreground text-xs">
                    {tHub('since', { when: when.short(since) })}
                  </span>
                ) : null}
              </span>
              <Button
                size="sm"
                variant="ghost"
                aria-label={t('remove', {
                  name: owner ?? channelDisplayName(row),
                })}
                onClick={() => onRemove(row)}
                className="text-muted-foreground hover:text-destructive"
              >
                <Trash2 className="size-4" />
                {tNumbers('remove')}
              </Button>
            </li>
          );
        })}
      </ul>
    </Fold>
  );
}

const AUTOMATION_STATE = {
  connected: 'working',
  disconnected: 'not_linked',
  unlinked: 'never_linked',
} as const;

/**
 * The number that sends the automatic messages lives in Settings → Staff
 * alerts. Said here so nobody looks for it in the list in vain.
 */
export function AutomationNumberLine({
  hub,
  onOpenSection,
}: {
  hub: NumberHub;
  onOpenSection: (section: SettingsSection) => void;
}) {
  const t = useTranslations('Settings.waHub.automation');
  const number = hub.automation?.number ?? null;
  const state = automationNumberState(number);
  if (!number || state === 'none') return null;
  return (
    <Panel className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
      <BellRing aria-hidden className="text-muted-foreground size-4 shrink-0" />
      <div className="min-w-0 flex-1 basis-56">
        <p className="text-foreground text-sm font-semibold">{t('title')}</p>
        <p className="text-muted-foreground text-xs">
          {[automationNumberName(number), t('body')]
            .filter(Boolean)
            .join(' · ')}
        </p>
      </div>
      <StatusPill state={AUTOMATION_STATE[state]} />
      <Button
        size="sm"
        variant="outline"
        render={<a href={settingsHref('staff-alerts')} />}
        nativeButton={false}
        onClick={(e) => {
          if (!isPlainClick(e)) return;
          e.preventDefault();
          onOpenSection('staff-alerts');
        }}
      >
        {t('open')}
      </Button>
      <div className="min-w-0 basis-full ps-7">
        <NumberNote
          name={t('title')}
          note={number.note}
          onSave={hub.noteAutomation}
        />
      </div>
    </Panel>
  );
}
