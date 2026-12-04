import { describe, expect, it } from 'vitest';

import { describeHandoff } from './ai-playground';

describe('describeHandoff', () => {
  it('says the knowledge search failed instead of passing for a plain hand-off', () => {
    const text = describeHandoff('error', 'Knowledge base search failed');
    expect(text).toContain('Knowledge base search failed');
    expect(text).toContain('embeddings key');
    expect(describeHandoff('error', null)).toContain('something failed');
  });

  it('keeps the keyword and no-match wording', () => {
    expect(describeHandoff('keyword', 'refund')).toContain('“refund”');
    expect(describeHandoff('no_knowledge', null)).toContain(
      'no knowledge-base match'
    );
    expect(describeHandoff('model', null)).toBe(
      'Would hand off to a human here'
    );
  });
});
