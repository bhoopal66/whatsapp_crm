import { describe, expect, it } from 'vitest';

import { codeLayer } from './checks/guardrail';

describe('a reply longer than what is screened', () => {
  it('goes to a person', () => {
    expect(codeLayer('a'.repeat(4000), [], {}).codeOutcome).toBe('send');
    const long = codeLayer('a'.repeat(4001), [], {});
    expect(long.codeOutcome).toBe('hold');
    expect(long.codeReasons).toContain('CODE_REPLY_TOO_LONG');
  });
});
