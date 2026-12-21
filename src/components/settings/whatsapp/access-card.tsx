'use client';

import { Users } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import type { NumberRow } from '@/lib/whatsapp/number-overview';
import { savedAccess } from '@/lib/whatsapp/team-allocation';

import { Panel } from './parts';
import type { NumberHub } from './use-number-hub';

type AccessSource = Pick<
  NumberHub,
  'isLive' | 'nameOf' | 'teams' | 'membersLoaded' | 'busyId'
>;

/** Who may use a number, in the words the list and its page share. */
export function useAccessText(
  row: NumberRow,
  hub: Pick<AccessSource, 'isLive' | 'nameOf' | 'teams' | 'membersLoaded'>
) {
  const t = useTranslations('Settings.numbers');
  const tHub = useTranslations('Settings.waHub');
  const access = savedAccess(row, hub.isLive);
  const teams = row.team_ids
    .map((id) => hub.teams.find((team) => team.id === id)?.name)
    .filter((name): name is string => !!name);
  // Without the member list there are no names, only how many.
  const people = hub.membersLoaded ? access.people.map(hub.nameOf) : [];
  const count = access.people.length;
  return {
    ...access,
    teams,
    people,
    count,
    /** Nobody but admins: somebody should look at it. */
    warn: access.adminsOnly,
    short: access.adminsOnly
      ? tHub('who.adminsOnly')
      : access.shared
        ? tHub('who.everyone')
        : tHub('who.people', { count }),
    /** Teams when there are any, else the people. */
    names:
      access.shared || access.adminsOnly
        ? null
        : (teams.length > 0 ? teams : people).join(', ') || null,
    title: access.adminsOnly
      ? t('adminsOnlyTitle')
      : access.shared
        ? t('sharedTitle')
        : t('allocatedTitle', { count }),
    body: access.adminsOnly
      ? access.teamsEmpty
        ? t('teamsEmptyShared')
        : t('adminsOnlyBody')
      : access.shared
        ? t('sharedBody')
        : null,
  };
}

/** "Who can use it" on a number's page, with the button that changes it. */
export function AccessCard({
  row,
  hub,
  onChange,
}: {
  row: NumberRow;
  hub: AccessSource;
  onChange: () => void;
}) {
  const t = useTranslations('Settings.numbers');
  const tHub = useTranslations('Settings.waHub');
  const access = useAccessText(row, hub);
  return (
    <Panel labelledBy="wa-number-access" className="flex flex-col p-4">
      <div className="flex items-start justify-between gap-3">
        <h3
          id="wa-number-access"
          className="text-foreground text-sm font-semibold"
        >
          {tHub('who.title')}
        </h3>
        <Button
          variant="outline"
          size="sm"
          onClick={onChange}
          disabled={hub.busyId !== null || !hub.membersLoaded}
          title={hub.membersLoaded ? undefined : t('membersUnavailable')}
        >
          <Users className="size-4" />
          {t('manageAccess')}
        </Button>
      </div>
      <p
        className={
          access.warn
            ? 'text-warning mt-2 text-sm font-medium'
            : 'text-foreground mt-2 text-sm font-medium'
        }
      >
        {access.title}
      </p>
      {access.body ? (
        <p className="text-muted-foreground mt-0.5 text-sm">{access.body}</p>
      ) : null}
      {access.teams.length > 0 || access.people.length > 0 ? (
        <ul className="mt-2.5 flex flex-wrap gap-1.5">
          {access.teams.map((name) => (
            <li
              key={`team-${name}`}
              className="bg-primary-soft text-primary inline-flex max-w-full items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-medium"
            >
              <Users aria-hidden className="size-3 shrink-0" />
              <span className="truncate">{name}</span>
            </li>
          ))}
          {access.people.map((name, i) => (
            <li
              key={`person-${i}-${name}`}
              className="bg-muted text-foreground max-w-full truncate rounded-full px-2.5 py-0.5 text-xs"
            >
              {name}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="text-muted-foreground mt-auto pt-3 text-xs">
        {tHub('who.note')}
      </p>
    </Panel>
  );
}
