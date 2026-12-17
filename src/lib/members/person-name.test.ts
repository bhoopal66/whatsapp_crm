import { describe, expect, it } from 'vitest';

import { personName } from './person-name';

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
