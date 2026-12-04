import { describe, expect, it } from 'vitest';

import type { CardView } from './actions';
import { rememberReplaceProblem } from './remember-replace';

const replacing: CardView = {
  kind: 'remember',
  text: 'x',
  replaces: { snippet: 'old' },
};
const plain: CardView = { kind: 'remember', text: 'x', replaces: null };

describe('rememberReplaceProblem', () => {
  it('is null unless a replacing remember card got replaced: false', () => {
    const failed = { replaced: false, replaceError: 'NOT_ALLOWED' };
    expect(rememberReplaceProblem(plain, failed)).toBeNull();
    expect(
      rememberReplaceProblem({ kind: 'note', body: 'x' }, failed)
    ).toBeNull();
    expect(
      rememberReplaceProblem(replacing, { replaced: true, replaceError: null })
    ).toBeNull();
    expect(rememberReplaceProblem(replacing, {})).toBeNull();
    expect(rememberReplaceProblem(replacing, null)).toBeNull();
    expect(rememberReplaceProblem(replacing, undefined)).toBeNull();
    expect(rememberReplaceProblem(replacing, 'nope')).toBeNull();
  });

  it.each([
    ['ITEM_NOT_FOUND', 'notFound'],
    ['NOT_ALLOWED', 'notAllowed'],
    ['TARGET_REPLACED', 'targetReplaced'],
    ['ALREADY_REPLACED', 'alreadyReplaced'],
    ['DUPLICATE_NOTE', 'duplicateNote'],
    ['SCOPE_INVALID', 'scopeInvalid'],
  ])('maps %s to %s', (code, reason) => {
    expect(
      rememberReplaceProblem(replacing, { replaced: false, replaceError: code })
    ).toEqual({ reason });
  });

  it('gives a null reason for a missing or unknown hint', () => {
    for (const replaceError of [null, undefined, 'WEIRD', 7])
      expect(
        rememberReplaceProblem(replacing, { replaced: false, replaceError })
      ).toEqual({ reason: null });
  });
});
