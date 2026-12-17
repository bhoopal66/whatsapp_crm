import { describe, expect, it } from 'vitest';

import { foldHidden, personName } from './person-name';

const nameOf = (id: string) => (id === 'a' ? 'Sara' : null);

describe('personName', () => {
  it('names a visible person', () => {
    expect(personName('a', nameOf, true, 'Colleague')).toBe('Sara');
  });

  it('says Colleague for a hidden one, never the id', () => {
    expect(personName('hidden', nameOf, true, 'Colleague')).toBe('Colleague');
  });

  it('names nobody for a record without a person, or before the list is in', () => {
    expect(personName(null, nameOf, true, 'Colleague')).toBeNull();
    expect(personName('hidden', nameOf, false, 'Colleague')).toBeNull();
  });
});

describe('foldHidden', () => {
  it('lists the named, then every hidden person as one entry', () => {
    expect(foldHidden(['h1', 'a', 'h2'], nameOf)).toEqual([
      { ids: ['a'], name: 'Sara' },
      { ids: ['h1', 'h2'], name: null },
    ]);
  });

  it('keeps hidden people with different answers apart', () => {
    const kind = (id: string) => (id === 'h2' ? 'declined' : 'accepted');
    expect(foldHidden(['h1', 'h2', 'h3'], nameOf, kind)).toEqual([
      { ids: ['h1', 'h3'], name: null },
      { ids: ['h2'], name: null },
    ]);
  });
});
