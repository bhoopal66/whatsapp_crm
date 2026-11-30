import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';
import type { TeamWithPeople } from '@/lib/teams/team-invitees';

import { TeamInvitePicker } from './team-invite-picker';

const SALES: TeamWithPeople = {
  id: 't1',
  name: 'Sales',
  leader_user_id: 'a',
  team_members: [{ user_id: 'b' }],
};

function render(
  teams: TeamWithPeople[],
  members: { user_id: string }[] = [{ user_id: 'a' }, { user_id: 'b' }]
) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      <TeamInvitePicker
        teams={teams}
        members={members}
        selected={[]}
        exclude={['a']}
        max={100}
        onAdd={() => {}}
      />
    </NextIntlClientProvider>
  );
}

describe('TeamInvitePicker', () => {
  it('renders nothing when the workspace has no teams', () => {
    expect(render([])).toBe('');
  });

  it('waits for the people list: teams alone would all read "(0 people)"', () => {
    expect(render([SALES], [])).toBe('');
    expect(render([SALES])).toContain('Add a whole team');
  });

  it('offers "Add a whole team" when there are teams', () => {
    const html = render([
      {
        id: 't1',
        name: 'Sales',
        leader_user_id: 'a',
        team_members: [{ user_id: 'b' }],
      },
    ]);
    expect(html).toContain('Add a whole team');
    expect(html).toContain('type="button"');
  });
});
