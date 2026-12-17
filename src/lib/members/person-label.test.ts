import { describe, expect, it } from 'vitest';

import { nameLabel, personLabel, withChosenPerson } from './person-label';

const words = { hidden: 'Colleague', nobody: 'Nobody' };

describe('personLabel', () => {
  it('names a person the reader may see', () => {
    expect(personLabel('u1', () => 'Sara', words)).toBe('Sara');
  });

  it.each([null, undefined, '', '  '])(
    'says Colleague for a hidden person (name %j), never the id',
    (name) => {
      expect(personLabel('u1', () => name, words)).toBe('Colleague');
    }
  );

  it('keeps the wording for nobody when there is no id', () => {
    expect(personLabel(null, () => 'Sara', words)).toBe('Nobody');
  });
});

describe('nameLabel', () => {
  it('tells an empty name (hidden) from none (nobody)', () => {
    expect(nameLabel('Sara', words)).toBe('Sara');
    expect(nameLabel('', words)).toBe('Colleague');
    expect(nameLabel(null, words)).toBe('Nobody');
  });
});

describe('withChosenPerson', () => {
  const people = [{ id: 'u1', name: 'Sara' }];

  it('adds a hidden person who is chosen, without their id as the name', () => {
    expect(withChosenPerson(people, 'u2', 'Colleague')).toEqual([
      ...people,
      { id: 'u2', name: 'Colleague' },
    ]);
  });

  it('leaves the list alone otherwise', () => {
    expect(withChosenPerson(people, 'u1', 'Colleague')).toBe(people);
    expect(withChosenPerson(people, null, 'Colleague')).toBe(people);
  });
});
