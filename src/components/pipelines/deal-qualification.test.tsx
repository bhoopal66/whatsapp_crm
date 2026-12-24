// Before the checklist is read the title carries no score: "0/6" would
// read as an answer. (What the screen does with saves is tested in
// lib/pipelines/qualification-store.test.ts.)
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';

import en from '../../../messages/en.json';

vi.mock('@/hooks/use-auth', () => ({
  useAuth: () => ({ accountId: 'acct', profile: { account_role: 'agent' } }),
}));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({}) }));

import { DealQualification } from './deal-qualification';

it('shows no score before the checklist is read', () => {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Dubai">
      <DealQualification
        dealId="deal"
        frame={(title, body) => (
          <section>
            <h3>{title}</h3>
            {body}
          </section>
        )}
      />
    </NextIntlClientProvider>
  );
  expect(html).toContain('<h3>Qualification</h3>');
  expect(html).not.toContain('<select');
});
