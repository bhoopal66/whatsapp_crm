'use client';

import { useMemo, useState } from 'react';
import { Loader2 } from 'lucide-react';
import { useTranslations } from 'next-intl';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { channelDisplayName } from '@/lib/whatsapp/channel-management';
import type { NumberRow } from '@/lib/whatsapp/number-overview';
import { savedAccess, teamPeople } from '@/lib/whatsapp/team-allocation';

import { ChangedNotice } from '../changed-notice';
import type { NumberAccess } from './use-number-access';
import type { NumberHub } from './use-number-hub';

const WARNING =
  'border-warning/30 bg-warning-soft text-warning rounded-md border px-3 py-2 text-xs';

/** Who may use a number: everyone, or the people and teams ticked here. */
export function AccessDialog({
  hub,
  access,
}: {
  hub: Pick<
    NumberHub,
    | 'numbers'
    | 'members'
    | 'teams'
    | 'teamsLoaded'
    | 'liveIds'
    | 'nameOf'
    | 'busyId'
    | 'load'
  >;
  access: NumberAccess;
}) {
  const t = useTranslations('Settings.numbers');
  const tHub = useTranslations('Settings.waHub.access');
  const tRoles = useTranslations('Settings.roles');
  const [search, setSearch] = useState('');

  const { row, draft, choosing, emptyWithoutTeams, changed } = access;
  const { members, teams, teamsLoaded, liveIds } = hub;
  const numbers = hub.numbers ?? [];

  const shown = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return members;
    return members.filter((m) =>
      `${m.full_name ?? ''} ${m.email ?? ''}`.toLowerCase().includes(q)
    );
  }, [members, search]);

  /** The stored lists by name, for the notice. */
  function storedText(stored: NumberRow): string {
    const people = stored.member_ids.map(hub.nameOf).join(', ');
    const teamNames = stored.team_ids
      .map((id) => teams.find((team) => team.id === id)?.name)
      .filter(Boolean)
      .join(', ');
    const parts = [
      people && t('storedPeople', { names: people }),
      teamNames && t('storedTeams', { names: teamNames }),
    ].filter(Boolean);
    if (parts.length > 0) return parts.join(' · ');
    return stored.access_restricted ? t('adminsOnlyTitle') : t('sharedTitle');
  }

  function toggle(list: string[], id: string, on: boolean): string[] {
    return on ? [...list, id] : list.filter((x) => x !== id);
  }

  return (
    <Dialog
      open={row !== null}
      onOpenChange={(open) => {
        if (open) return;
        setSearch('');
        access.close();
      }}
    >
      {/* The column may shrink: a long line of names must not widen it. */}
      <DialogContent className="border-border bg-popover text-popover-foreground grid-cols-[minmax(0,1fr)] sm:max-w-lg">
        <DialogHeader>
          <DialogTitle className="text-popover-foreground">
            {t('accessTitle', { name: row ? channelDisplayName(row) : '' })}
          </DialogTitle>
          <DialogDescription className="text-muted-foreground">
            {tHub('desc')}
          </DialogDescription>
        </DialogHeader>

        <RadioGroup
          value={choosing ? 'chosen' : 'everyone'}
          onValueChange={(next) =>
            next === 'everyone'
              ? access.shareWithEveryone()
              : access.choosePeople()
          }
          className="gap-2"
        >
          {(['everyone', 'chosen'] as const).map((option) => (
            <div
              key={option}
              className="border-border has-data-checked:border-primary has-data-checked:bg-primary-soft flex items-start gap-3 rounded-lg border px-3 py-2.5"
            >
              <RadioGroupItem
                id={`wa-access-${option}`}
                value={option}
                className="mt-0.5"
              />
              <Label
                htmlFor={`wa-access-${option}`}
                className="block flex-1 cursor-pointer font-normal"
              >
                <span className="text-foreground block text-sm font-medium">
                  {tHub(`${option}.title`)}
                </span>
                <span className="text-muted-foreground mt-0.5 block text-xs leading-normal">
                  {tHub(`${option}.body`)}
                </span>
              </Label>
            </div>
          ))}
        </RadioGroup>

        {teamsLoaded ? null : (
          <div className="border-warning/30 bg-warning-soft text-warning flex flex-wrap items-center justify-between gap-2 rounded-md border px-3 py-2 text-xs">
            <p>{t(emptyWithoutTeams ? 'teamsNeeded' : 'teamsUnavailable')}</p>
            <Button size="sm" variant="outline" onClick={() => void hub.load()}>
              {t('retry')}
            </Button>
          </div>
        )}

        {choosing ? (
          <>
            {teamsLoaded && teams.length > 0 ? (
              <div className="space-y-1.5">
                <Label>{t('teamsHeading')}</Label>
                <div className="border-border bg-muted/40 max-h-40 space-y-1 overflow-y-auto rounded-md border p-2">
                  {teams.map((team) => {
                    const count = teamPeople(team).filter((id) =>
                      liveIds.has(id)
                    ).length;
                    return (
                      <label
                        key={team.id}
                        className="text-foreground hover:bg-muted flex items-center gap-2 rounded px-1.5 py-1 text-sm"
                      >
                        <Checkbox
                          checked={access.teamIds.includes(team.id)}
                          onCheckedChange={(next) =>
                            access.setTeamIds((prev) =>
                              toggle(prev, team.id, next === true)
                            )
                          }
                        />
                        <span className="min-w-0 flex-1 truncate">
                          {team.name}
                        </span>
                        <span className="text-muted-foreground shrink-0 text-xs">
                          {t('teamPeopleCount', { count })}
                        </span>
                      </label>
                    );
                  })}
                </div>
                <p className="text-muted-foreground text-xs">
                  {tHub('teamsHint')}
                </p>
              </div>
            ) : null}

            <div className="space-y-1.5">
              <Label htmlFor="wa-access-search">{t('peopleHeading')}</Label>
              <Input
                id="wa-access-search"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={t('searchMembers')}
              />
              <div className="border-border bg-muted/40 max-h-60 space-y-1 overflow-y-auto rounded-md border p-2">
                {shown.length === 0 ? (
                  <p className="text-muted-foreground p-2 text-sm">
                    {t('noMembers')}
                  </p>
                ) : (
                  shown.map((m) => {
                    const viaTeams = draft.viaTeams.get(m.user_id);
                    const others = numbers.filter(
                      (n) =>
                        n.id !== row?.id &&
                        savedAccess(n).people.includes(m.user_id)
                    );
                    const about = [
                      viaTeams && t('viaTeam', { names: viaTeams.join(', ') }),
                      others.length > 0 &&
                        t('alsoOn', {
                          names: others.map(channelDisplayName).join(', '),
                        }),
                    ].filter(Boolean);
                    return (
                      <label
                        key={m.user_id}
                        className="text-foreground hover:bg-muted flex items-center gap-2 rounded px-1.5 py-1 text-sm"
                      >
                        <Checkbox
                          // Reached through a ticked team: shown ticked and
                          // locked, because unticking here could not take the
                          // number away.
                          checked={
                            !!viaTeams || access.people.includes(m.user_id)
                          }
                          disabled={!!viaTeams}
                          className="data-disabled:opacity-50"
                          onCheckedChange={(next) =>
                            access.setPeople((prev) =>
                              toggle(prev, m.user_id, next === true)
                            )
                          }
                        />
                        <span className="min-w-0 flex-1">
                          <span className="block truncate">
                            {m.full_name || m.email}
                            {m.deactivated_at ? (
                              <span className="text-warning ms-1.5 text-xs">
                                {tHub('deactivated')}
                              </span>
                            ) : null}
                          </span>
                          {about.length > 0 ? (
                            <span className="text-muted-foreground block text-xs">
                              {about.join(' · ')}
                            </span>
                          ) : null}
                        </span>
                        <span className="text-muted-foreground shrink-0 text-xs capitalize">
                          {tRoles(m.role)}
                        </span>
                      </label>
                    );
                  })
                )}
              </div>
            </div>
          </>
        ) : null}

        {draft.adminsOnly && !draft.teamsEmpty ? (
          <p className={WARNING}>{t('draftAdminsOnly')}</p>
        ) : null}
        {draft.teamsEmpty ? (
          <p className={WARNING}>
            {draft.adminsOnly
              ? t('draftTeamsEmptyShared')
              : t('draftTeamsEmpty')}
          </p>
        ) : null}
        {choosing && !draft.adminsOnly && !emptyWithoutTeams ? (
          <p className="text-muted-foreground text-xs">
            {draft.shared
              ? t('draftShared')
              : t('draftAllocated', { count: draft.people.length })}
          </p>
        ) : null}

        {changed && row ? (
          <ChangedNotice
            text={
              changed.stored
                ? t('accessChangedStored', {
                    stored: storedText(changed.stored),
                  })
                : t('accessChangedUnread')
            }
            busy={access.rereading}
            label={changed.stored ? undefined : t('retry')}
            onReload={access.reload}
          />
        ) : null}

        <DialogFooter>
          <Button
            variant="ghost"
            onClick={() => {
              setSearch('');
              access.close();
            }}
          >
            {t('cancel')}
          </Button>
          <Button
            onClick={() => void access.save()}
            disabled={
              hub.busyId !== null || changed !== null || emptyWithoutTeams
            }
          >
            {row && hub.busyId === row.id ? (
              <Loader2 className="size-4 animate-spin" />
            ) : null}
            {t('saveAccess')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
