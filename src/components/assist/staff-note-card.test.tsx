import { renderToStaticMarkup } from 'react-dom/server';
import { NextIntlClientProvider } from 'next-intl';
import { describe, expect, it } from 'vitest';

import ar from '../../../messages/ar.json';
import en from '../../../messages/en.json';
import ko from '../../../messages/ko.json';
import type {
  NoteError,
  NoteState,
  PreparedNote,
} from '@/lib/staff-assist/client';

import { StaffNoteCard } from './staff-note-card';

const words = en.StaffAssistant.note;

const note = (
  state: NoteState,
  over: Partial<PreparedNote['card']> = {},
  error?: NoteError
): PreparedNote => ({
  state,
  error,
  card: {
    pendingId: 'pending-1',
    nonce: 'nonce-1',
    contactId: 'c1',
    note: 'Sends the salary certificate on Sunday',
    customer: { name: 'Asha Rao', phoneEnding: '4567' },
    masked: false,
    ...over,
  },
});

/** Its text as a person reads it, and the labels of its buttons. */
function render(n: PreparedNote) {
  const html = renderToStaticMarkup(
    <NextIntlClientProvider locale="en" messages={en}>
      <StaffNoteCard
        note={n}
        onSave={() => {}}
        onDraft={() => {}}
        onDrop={() => {}}
        onOpenCustomer={() => {}}
      />
    </NextIntlClientProvider>
  )
    .replaceAll('&#x27;', "'")
    .replaceAll('&quot;', '"');
  const buttons = [...html.matchAll(/<button[^>]*>(.*?)<\/button>/g)].map((m) =>
    m[1].replace(/<[^>]*>/g, '')
  );
  return { html, buttons };
}

describe('StaffNoteCard', () => {
  it('shows whom the note is for, its exact text and that it is not saved', () => {
    const { html, buttons } = render(note('open'));
    expect(html).toContain('Note for Asha Rao');
    expect(html).toContain('Phone ending 4567');
    expect(html).toContain('Sends the salary certificate on Sunday');
    expect(html).toContain(words.notSaved);
    expect(buttons).toEqual([words.drop, words.edit, words.save]);
    expect(html).not.toMatch(/pending-1|nonce-1/);
  });

  it('says when a number was hidden from the AI, only while it can be changed', () => {
    const over = { note: 'Her ID is [EID]', masked: true };
    expect(render(note('open', over)).html).toContain(words.masked);
    expect(render(note('saved', over)).html).not.toContain(words.masked);
    expect(render(note('open')).html).not.toContain(words.masked);
  });

  it('manages without a name or number', () => {
    const { html } = render(
      note('open', { customer: { name: null, phoneEnding: null } })
    );
    expect(html).toContain(words.titleNoName);
    expect(html).not.toContain('Phone ending');
  });

  it('shows the changed text while it is being changed', () => {
    const { html, buttons } = render({ ...note('open'), draft: 'On Monday' });
    expect(html).toMatch(/<textarea[^>]*>On Monday<\/textarea>/);
    expect(html).not.toContain('Sends the salary certificate on Sunday');
    expect(buttons).toEqual([words.cancelEdit, words.save]);
    expect(html).not.toContain(' disabled=""');
    // Nothing left to save.
    expect(render({ ...note('open'), draft: '  ' }).html).toContain(
      ' disabled=""'
    );
  });

  it('keeps a change readable when it can no longer be saved', () => {
    const lost = { ...note('lost', {}, 'changed'), draft: 'On Monday' };
    const { html, buttons } = render(lost);
    expect(html).toContain('On Monday');
    expect(html).not.toContain('<textarea');
    expect(buttons).toEqual([]);
  });

  it('cannot be pressed twice while it saves', () => {
    const { html } = render(note('saving'));
    expect(html.match(/<button[^>]* disabled=""/g)).toHaveLength(3);
  });

  it('says it is saved, and where, with nothing left to press', () => {
    const { html, buttons } = render(note('saved'));
    expect(html).toContain(words.saved);
    expect(html).toMatch(/<a [^>]*href="[^"]*c1[^"]*"/);
    expect(html).not.toContain(words.notSaved);
    expect(buttons).toEqual([]);
  });

  it('keeps the text of a dropped one, without a link', () => {
    const { html, buttons } = render(note('dropped'));
    expect(html).toContain(words.dropped);
    expect(html).toContain('Sends the salary certificate on Sunday');
    expect(html).not.toContain('<a ');
    expect(buttons).toEqual([]);
  });

  it('says why it was not saved: to try again, or that it is lost', () => {
    const again = render(note('open', {}, 'again'));
    expect(again.html).toContain(words.errors.again);
    expect(again.buttons).toContain(words.save);
    const lost = render(note('lost', {}, 'expired'));
    expect(lost.html).toContain(words.errors.expired);
    expect(lost.html).toContain('Sends the salary certificate on Sunday');
    expect(lost.buttons).toEqual([]);
  });

  it('has words for every failure in every language', () => {
    const errors: Record<NoteError, true> = {
      expired: true,
      notFound: true,
      refused: true,
      changed: true,
      busy: true,
      failed: true,
      again: true,
      unsure: true,
    };
    for (const m of [en, ar, ko])
      expect(Object.keys(m.StaffAssistant.note.errors).sort()).toEqual(
        Object.keys(errors).sort()
      );
  });
});
