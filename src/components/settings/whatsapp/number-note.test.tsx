import { NextIntlClientProvider } from 'next-intl';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import type { NumberRow } from '@/lib/whatsapp/number-overview';

import en from '../../../../messages/en.json';
import { NumberDetail } from './number-detail';
import { NumberNote } from './number-note';
import { NumbersList } from './numbers-list';
import { AutomationNumberLine } from './personal-numbers';
import type { NumberHub } from './use-number-hub';

const draw = (node: React.ReactNode) =>
  renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Dubai">
      {node}
    </NextIntlClientProvider>
  );
const save = async () => true;

const row = (over: Partial<NumberRow> = {}): NumberRow => ({
  id: 'n1',
  provider: 'openwa',
  label: 'Sales line',
  phone_number_id: 'sess-1',
  waba_id: '971500000101',
  note: null,
  is_primary: false,
  status: 'connected',
  registered_at: null,
  member_ids: [],
  team_ids: [],
  team_member_ids: [],
  conversation_count: 0,
  ...over,
});
const hub = {
  checks: {},
  report: null,
  extrasLoading: false,
  routes: [],
  checking: false,
  busyId: null,
  membersLoaded: true,
  teams: [],
  isLive: () => true,
  nameOf: (id: string) => id,
  automation: {
    configured: true,
    number: {
      id: 'auto',
      label: 'Robot',
      phone: '971500000109',
      status: 'connected',
      linked: true,
      fallback: false,
      note: 'Phone 7, drawer',
    },
  },
} as unknown as NumberHub;

describe('NumberNote', () => {
  it('shows the note with a button that names the number', () => {
    const html = draw(
      <NumberNote name="Sales line" note="Phone 3, blue case" onSave={save} />
    );
    expect(html).toContain('Phone 3, blue case');
    expect(html).toContain('aria-label="Change the note on Sales line"');
    expect(html).not.toContain('Add note');
  });

  it('offers to add one where there is none', () => {
    const html = draw(
      <NumberNote name="Sales line" note={null} onSave={save} />
    );
    expect(html).toContain('Add note');
    expect(html).toContain('aria-label="Add note on Sales line"');
  });
});

describe('the numbers page', () => {
  it("has every number's note on its line, outside the link to its page", () => {
    const html = draw(
      <NumbersList
        hub={hub}
        numbers={[
          row({ note: 'Phone 3, blue case' }),
          row({ id: 'n2', label: 'Support line' }),
        ]}
        onOpen={() => {}}
      />
    );
    const lines = html.split('<li').slice(1);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('Phone 3, blue case');
    expect(lines[1]).toContain('Add note on Support line');
    for (const line of lines) {
      const link = line.slice(line.indexOf('<a'), line.indexOf('</a>'));
      expect(link).not.toContain('<button');
      expect(link).not.toContain('Phone 3');
    }
  });

  it("has it on the number's own page", () => {
    const html = draw(
      <NumberDetail
        hub={hub}
        row={row({ note: 'Phone 3, blue case' })}
        defaultRow={null}
        problem={null}
        settingsOpen={false}
        onSettingsOpenChange={() => {}}
        onBack={() => {}}
        onFix={() => {}}
        onAccess={() => {}}
        onRemove={() => {}}
        onOpenSection={() => {}}
      />
    );
    expect(html).toContain('Phone 3, blue case');
    expect(html).toContain('aria-label="Change the note on Sales line"');
  });

  it('has the note of the number for automatic messages as well', () => {
    const html = draw(
      <AutomationNumberLine hub={hub} onOpenSection={() => {}} />
    );
    expect(html).toContain('Phone 7, drawer');
  });
});
