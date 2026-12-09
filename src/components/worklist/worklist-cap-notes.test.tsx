/**
 * The cap notes of "Gone quiet" and "Ready for a next product" on My
 * worklist, rendered server-side (no DOM in the test env). The page
 * decides `capped` on the whole load; an agent or team filter can then
 * leave fewer rows than the cap, or none, and the note must still say
 * the list was cut off (it once vanished, so a filtered list looked
 * complete). The waiting list's own notes are in waiting-customers.test.
 */
import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import en from '../../../messages/en.json';
import { parseNextProductCustomers } from '@/lib/worklist/next-product';
import { parseQuietChats } from '@/lib/worklist/quiet';

import { NextProductCustomers } from './next-product-customers';
import { QuietChats } from './quiet-chats';

const NOW = Date.parse('2026-12-09T12:00:00Z');
const DAY = 86_400_000;

function render(node: React.ReactNode) {
  return renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="UTC">
      {node}
    </NextIntlClientProvider>
  );
}

const nameOf = () => null;

const QUIET = parseQuietChats([
  {
    conversation_id: 'c-1',
    contact_name: 'Mariam',
    assigned_agent_id: 'u-omar',
    quiet_since: new Date(NOW - 3 * DAY).toISOString(),
  },
  {
    conversation_id: 'c-2',
    contact_name: 'Huda',
    assigned_agent_id: 'u-omar',
    quiet_since: new Date(NOW - 4 * DAY).toISOString(),
  },
]);

const READY = parseNextProductCustomers([
  {
    contact_id: 'k-1',
    contact_name: 'Mariam',
    case_id: 'case-1',
    case_agent_id: 'u-omar',
    closed_at: new Date(NOW - 40 * DAY).toISOString(),
  },
  {
    contact_id: 'k-2',
    contact_name: 'Huda',
    case_id: 'case-2',
    case_agent_id: 'u-omar',
    closed_at: new Date(NOW - 60 * DAY).toISOString(),
  },
]);

describe('Gone quiet: cap note', () => {
  const note = 'This list checks only the 100 most recent';

  it('shows when the load was cut off, whatever the filter left', () => {
    expect(QUIET).toHaveLength(2);
    expect(
      render(<QuietChats rows={QUIET} nameOf={nameOf} now={NOW} capped={100} />)
    ).toContain(note);
    // None left: one line that claims nothing past the cut.
    const none = render(
      <QuietChats rows={[]} nameOf={nameOf} now={NOW} capped={100} />
    );
    expect(none).toContain(
      'None of the 100 most recent is in this view, so older quiet chats may be missing.'
    );
    expect(none).not.toContain('No chats have gone quiet.');
    expect(none).not.toContain(note);
  });

  it('says "none" plainly when the load was whole', () => {
    const none = render(<QuietChats rows={[]} nameOf={nameOf} now={NOW} />);
    expect(none).toContain('No chats have gone quiet.');
    expect(none).not.toContain('in this view');
  });

  it('stays away when the load was whole', () => {
    expect(
      render(<QuietChats rows={QUIET} nameOf={nameOf} now={NOW} />)
    ).not.toContain('This list checks only');
  });
});

describe('Ready for a next product: cap note', () => {
  const note =
    'This list checks only the 100 customers who have waited longest';

  it('shows under the rows a filter left', () => {
    expect(READY).toHaveLength(2);
    const html = render(
      <NextProductCustomers rows={READY} now={NOW} capped={100} />
    );
    expect(html).toContain('data-testid="worklist-next-product"');
    expect(html).toContain('>2 customers<');
    expect(html).toContain(note);
  });

  it('keeps the section, saying why it is empty, when a filter left no rows', () => {
    const html = render(
      <NextProductCustomers rows={[]} now={NOW} capped={100} />
    );
    expect(html).toContain('data-testid="worklist-next-product"');
    expect(html).toContain(
      'None of the 100 customers who have waited longest is in this view, so more may be ready.'
    );
    // No "0 customers" badge, no empty list, no second note.
    expect(html).not.toContain('>0 customers<');
    expect(html).not.toContain('<ul');
    expect(html).not.toContain(note);
  });

  it('is hidden with no rows and a whole load, and has no note when whole', () => {
    expect(render(<NextProductCustomers rows={[]} now={NOW} />)).toBe('');
    expect(render(<NextProductCustomers rows={null} now={NOW} />)).toBe('');
    expect(
      render(<NextProductCustomers rows={READY} now={NOW} />)
    ).not.toContain('This list checks only');
  });
});
