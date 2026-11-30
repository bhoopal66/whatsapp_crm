'use client';

import { useState } from 'react';
import { useTranslations } from 'next-intl';
import { ChevronDown, Users } from 'lucide-react';

import { Button } from '@/components/ui/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import {
  addTeamInvitees,
  invitableTeamPeople,
  teamInviteNotes,
  teamPeople,
  type InvitableMember,
  type TeamInviteNote,
  type TeamWithPeople,
} from '@/lib/teams/team-invitees';

/**
 * "Add a whole team": one pick adds every invitable person of a team
 * (leader and members, live, not the host / organiser) to the selection,
 * up to the cap. Shared by the meeting form and the calendar event
 * dialog; hidden when the workspace has no teams. The server still
 * validates every invitee.
 */
export function TeamInvitePicker({
  teams,
  members,
  selected,
  exclude,
  max,
  onAdd,
}: {
  teams: readonly TeamWithPeople[];
  members: readonly InvitableMember[];
  selected: readonly string[];
  /** Never invited: the host / organiser. */
  exclude: readonly (string | null | undefined)[];
  max: number;
  /** Appends these user ids to the selection. */
  onAdd: (userIds: string[]) => void;
}) {
  const t = useTranslations('Meetings.form.teamPick');
  const [status, setStatus] = useState<{
    team: string;
    notes: TeamInviteNote[];
  } | null>(null);

  // The teams and the people load separately: until the people are in,
  // every team would read "(0 people)" and a pick would add nobody.
  if (teams.length === 0 || members.length === 0) return null;

  const pick = (team: TeamWithPeople) => {
    const result = addTeamInvitees({
      teamPeople: teamPeople(team),
      members,
      selected,
      exclude,
      max,
    });
    if (result.add.length > 0) onAdd(result.add);
    setStatus({ team: team.name, notes: teamInviteNotes(result) });
  };

  const line = (note: TeamInviteNote, team: string) => {
    switch (note.kind) {
      case 'added':
        return t('added', { count: note.count, team });
      case 'allAlready':
        return t('allAlready', { team });
      case 'nobody':
        return t('nobody', { team });
      case 'overCap':
        return t('overCap', { count: note.count, max });
      default: {
        const unknown: never = note;
        return unknown;
      }
    }
  };

  return (
    <div className="space-y-1">
      <DropdownMenu>
        <DropdownMenuTrigger
          render={<Button type="button" variant="outline" size="sm" />}
        >
          <Users data-icon="inline-start" aria-hidden />
          {t('label')}
          <ChevronDown data-icon="inline-end" aria-hidden />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-auto min-w-52">
          {teams.map((team) => (
            <DropdownMenuItem key={team.id} onClick={() => pick(team)}>
              {t('option', {
                name: team.name,
                count: invitableTeamPeople(teamPeople(team), members, exclude)
                  .length,
              })}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
      <p
        className="text-muted-foreground text-start text-xs"
        aria-live="polite"
      >
        {status?.notes.map((note) => line(note, status.team)).join(' · ')}
      </p>
    </div>
  );
}
