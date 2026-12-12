import { describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';

import en from '../../../messages/en.json';
import type { FollowUpResults } from '@/lib/settings/add-person';
import { AddPersonResult } from './add-person-result';

// The node environment cannot open the dialog, so this pins what the
// result step shows; what it decides lives in lib/settings/add-person.

const PASSWORD = 'Xk7mPq2Rt9Wz4n';
const t = en.Settings.createMember;

const NOTHING: FollowUpResults = {
  department: 'notNeeded',
  team: 'notNeeded',
  whatsapp: 'notNeeded',
  teamName: null,
  teamChanged: false,
};

function render(created: boolean, followUps: FollowUpResults = NOTHING) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      <AddPersonResult
        name="Sara Ahmed"
        created={created}
        login={{
          signInUrl: 'https://crm.example/login',
          email: 'sara@example.com',
          password: PASSWORD,
        }}
        followUps={followUps}
        department="hr"
        onCopy={vi.fn()}
      />
    </NextIntlClientProvider>
  );
}

describe('AddPersonResult', () => {
  it('shows the login details and one copy button for a new login', () => {
    const html = render(true);
    expect(html).toContain('Sara Ahmed is added');
    expect(html).toContain(t.loginDetails);
    expect(html).toContain('https://crm.example/login');
    expect(html).toContain('sara@example.com');
    expect(html).toContain(PASSWORD);
    expect(html.split(t.copyLoginDetails)).toHaveLength(2);
    expect(html).toContain(t.noEmailSent);
    expect(html).not.toContain(t.existingLogin);
  });

  it('never shows the password when an existing login was added', () => {
    const html = render(false);
    expect(html).toContain(t.existingLogin);
    expect(html).not.toContain(PASSWORD);
    expect(html).not.toContain(t.copyLoginDetails);
    expect(html).not.toContain(t.loginDetails);
  });

  it('warns where to fix a follow-up that failed', () => {
    const html = render(true, {
      ...NOTHING,
      team: 'failed',
      teamName: 'Sales A',
      department: 'done',
    });
    expect(html).toContain('Could not add them to the team');
    expect(html).toContain('Department set to HR');
    expect(html).not.toContain('Added to team');
  });

  it('says which team they joined', () => {
    const html = render(true, {
      ...NOTHING,
      team: 'done',
      teamName: 'Sales A',
      teamChanged: true,
    });
    expect(html).toContain('Added to team Sales A');
  });

  it('shows the WhatsApp number outcome', () => {
    expect(render(true, { ...NOTHING, whatsapp: 'done' })).toContain(
      t.whatsappDone
    );
    const failed = render(true, { ...NOTHING, whatsapp: 'failed' });
    expect(failed).toContain('Could not save the WhatsApp number');
  });

  it('adds no follow-up lines when none ran', () => {
    const html = render(true);
    expect(html).not.toContain('<ul');
  });
});
