import { describe, expect, it } from 'vitest';

import { parseEvents } from './events';

describe('parseEvents', () => {
  it('maps a state to a key, an unknown one to waiting', () => {
    const out = parseEvents({
      events: [
        {
          at: 't1',
          state: 'filed',
          personName: 'Ravi',
          caseNumber: 'TC-26-00001-RAK',
        },
        { at: 't2', state: 'untagged' },
        { at: 't3', state: 'weird' },
        { state: 'filed' },
        null,
      ],
    });
    expect(out.map((e) => e.key)).toEqual(['filed', 'waiting', 'waiting']);
    expect(out[0]).toMatchObject({
      who: 'Ravi',
      caseNumber: 'TC-26-00001-RAK',
    });
  });
  it('is empty for anything that is not a list', () => {
    expect(parseEvents(null)).toEqual([]);
    expect(parseEvents({ events: 'x' })).toEqual([]);
  });
});
