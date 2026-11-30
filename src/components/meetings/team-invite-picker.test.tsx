import { describe, expect, it } from 'vitest';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';
import type { TeamWithPeople } from '@/lib/teams/team-invitees';

import { TeamInvitePicker } from './team-invite-picker';

function render(teams: TeamWithPeople[]) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      <TeamInvitePicker
        teams={teams}
        members={[{ user_id: 'a' }, { user_id: 'b' }]}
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
