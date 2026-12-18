import { describe, expect, it } from 'vitest';
import { chatHref, noteAnchorId, noteToShow } from './note-link';

const C = '11111111-2222-3333-4444-555555555555';
const N = 'AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE';

describe('note links', () => {
  it('opens the chat alone without a note', () => {
    expect(chatHref(C)).toBe(`/inbox?c=${C}`);
    expect(chatHref(C, null)).toBe(`/inbox?c=${C}`);
  });

  it('opens the chat at the note', () => {
    expect(chatHref(C, N)).toBe(`/inbox?c=${C}&note=${N.toLowerCase()}`);
  });

  it('drops a value that is no note id', () => {
    expect(chatHref(C, 'x&c=evil')).toBe(`/inbox?c=${C}`);
    expect(noteToShow('')).toBeNull();
    expect(noteToShow(null)).toBeNull();
    expect(noteToShow(` ${N} `)).toBe(N.toLowerCase());
  });

  it('names the note in the thread', () => {
    expect(noteAnchorId('n1')).toBe('chat-note-n1');
  });
});
