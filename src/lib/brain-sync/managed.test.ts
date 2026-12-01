import { describe, expect, it } from 'vitest';

import { anyManaged, parseManagedSections } from './managed';

describe('parseManagedSections', () => {
  it('reads the managed sections of an enabled, applied brain', () => {
    expect(
      parseManagedSections({
        enabled: true,
        applied: { managed: ['system_prompt', 'knowledge'] },
      })
    ).toEqual(['system_prompt', 'knowledge']);
  });

  it('drops unknown names', () => {
    expect(
      parseManagedSections({
        enabled: true,
        applied: { managed: ['answers', 'bogus', 3] },
      })
    ).toEqual(['answers']);
  });

  it('is empty when off, never applied, or not an object', () => {
    expect(parseManagedSections({ enabled: false, applied: null })).toEqual([]);
    expect(parseManagedSections({ enabled: true, applied: null })).toEqual([]);
    expect(
      parseManagedSections({ enabled: true, applied: { managed: 'x' } })
    ).toEqual([]);
    expect(parseManagedSections({ error: 'Forbidden' })).toEqual([]);
    expect(parseManagedSections(null)).toEqual([]);
    expect(parseManagedSections('x')).toEqual([]);
  });
});

describe('anyManaged', () => {
  it('shows only when a listed section is managed', () => {
    expect(anyManaged(['handoff_message'], ['handoff_message'])).toBe(true);
    expect(
      anyManaged(['handoff_message', 'escalation_keywords'], ['system_prompt'])
    ).toBe(false);
    expect(anyManaged(['partner_banks'], [])).toBe(false);
  });
});
