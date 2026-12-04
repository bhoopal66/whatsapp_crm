import { describe, expect, it } from 'vitest';

import { BRAIN_SOURCE_KINDS } from './ports';
import {
  BRAIN_QUERY_MAX,
  BRAIN_QUERY_MIN,
  BRAIN_UI_SOURCE_KINDS,
  canMarkOutdated,
  hitHref,
  isBrainDisabled,
  parseCaseScope,
  parseRememberAnswer,
  parseReplaceAnswer,
  parseSearchHits,
  queryProblem,
  rememberCaseOptions,
  replaceCaseFor,
  replaceErrorKey,
  replaceProblem,
} from './ui';

describe('queryProblem', () => {
  it('asks for at least 2 characters after trimming', () => {
    expect(BRAIN_QUERY_MIN).toBe(2);
    expect(queryProblem('')).toBe('short');
    expect(queryProblem('a')).toBe('short');
    expect(queryProblem('  a  ')).toBe('short');
    expect(queryProblem('ab')).toBeNull();
    expect(queryProblem(' statements ')).toBeNull();
  });
  it('refuses more than 300 characters', () => {
    expect(BRAIN_QUERY_MAX).toBe(300);
    expect(queryProblem('x'.repeat(300))).toBeNull();
    expect(queryProblem('x'.repeat(301))).toBe('long');
  });
});

describe('hitHref', () => {
  it('links a case hit to its case page; a workspace hit has no link', () => {
    expect(hitHref({ caseId: 'TC-24102' })).toBe('/cases/TC-24102');
    expect(hitHref({ caseId: 'TC-1/x y' })).toBe('/cases/TC-1%2Fx%20y');
    expect(hitHref({ caseId: null })).toBeNull();
  });
});

describe('rememberCaseOptions', () => {
  it('scoped case first, then distinct hit cases in order, workspace hits skipped', () => {
    const hits = [
      { caseId: 'TC-2' },
      { caseId: null },
      { caseId: 'TC-1' },
      { caseId: 'TC-2' },
      { caseId: 'TC-9' },
    ];
    expect(rememberCaseOptions(hits)).toEqual(['TC-2', 'TC-1', 'TC-9']);
    expect(rememberCaseOptions(hits, 'TC-1')).toEqual(['TC-1', 'TC-2', 'TC-9']);
    expect(rememberCaseOptions([], 'TC-5')).toEqual(['TC-5']);
    expect(rememberCaseOptions([])).toEqual([]);
  });
});

describe('BRAIN_UI_SOURCE_KINDS', () => {
  it('equals the server list', () => {
    expect([...BRAIN_UI_SOURCE_KINDS]).toEqual([...BRAIN_SOURCE_KINDS]);
  });
});

describe('parseCaseScope', () => {
  it('keeps a UUID and drops anything else', () => {
    const id = '0b5f3c1e-7a2d-4c8e-9f10-123456789abc';
    expect(parseCaseScope(id)).toBe(id);
    expect(parseCaseScope(` ${id} `)).toBe(id);
    expect(parseCaseScope('TC-1')).toBeNull();
    expect(parseCaseScope('')).toBeNull();
    expect(parseCaseScope(null)).toBeNull();
  });
});

describe('parseSearchHits', () => {
  it('keeps well-formed hits, drops the score and bad rows', () => {
    const body = {
      hits: [
        {
          itemId: 'a',
          snippet: 'statement [phone]',
          sourceKind: 'note',
          caseId: 'c1',
          score: 0.9,
          aiGenerated: false,
          citation: { kind: 'note', id: 'n1' },
        },
        {
          itemId: 'b',
          snippet: 's',
          sourceKind: 'page',
          caseId: null,
          aiGenerated: true,
        },
        { itemId: 'c', snippet: 's', sourceKind: 'bogus', caseId: null },
        { itemId: 4, snippet: 's', sourceKind: 'note', caseId: null },
        null,
      ],
    };
    expect(parseSearchHits(body)).toEqual([
      {
        itemId: 'a',
        snippet: 'statement [phone]',
        sourceKind: 'note',
        caseId: 'c1',
        aiGenerated: false,
        status: 'current',
        replacedAt: null,
        olderVersions: [],
        undoable: false,
      },
      {
        itemId: 'b',
        snippet: 's',
        sourceKind: 'page',
        caseId: null,
        aiGenerated: true,
        status: 'current',
        replacedAt: null,
        olderVersions: [],
        undoable: false,
      },
    ]);
  });
  it('null on a bad shape', () => {
    expect(parseSearchHits(null)).toBeNull();
    expect(parseSearchHits({ hits: 'x' })).toBeNull();
    expect(parseSearchHits({ hits: [] })).toEqual([]);
  });
});

describe('parseSearchHits, superseded items', () => {
  const row = (id: string, extra: Record<string, unknown> = {}) => ({
    itemId: id,
    snippet: `s${id}`,
    sourceKind: 'note',
    caseId: null,
    aiGenerated: false,
    ...extra,
  });

  it('an old answer without the fields gets the defaults', () => {
    const [h] = parseSearchHits({ hits: [row('a')] })!;
    expect(h.status).toBe('current');
    expect(h.replacedAt).toBeNull();
    expect(h.olderVersions).toEqual([]);
  });

  it('parses a replaced top-level hit and its date', () => {
    const [h] = parseSearchHits({
      hits: [
        row('a', { status: 'replaced', replacedAt: '2026-11-01T10:00:00Z' }),
      ],
    })!;
    expect(h.status).toBe('replaced');
    expect(h.replacedAt).toBe('2026-11-01T10:00:00Z');
  });

  it('a non-string replacedAt is null, a non-array olderVersions is []', () => {
    const [h] = parseSearchHits({
      hits: [row('a', { replacedAt: 5, olderVersions: 'x' })],
    })!;
    expect(h.replacedAt).toBeNull();
    expect(h.olderVersions).toEqual([]);
  });

  it('an unknown status is current', () => {
    const [h] = parseSearchHits({ hits: [row('a', { status: 'archived' })] })!;
    expect(h.status).toBe('current');
  });

  it('parses nested versions in order, capped at 3, one level deep', () => {
    const old = (id: string) =>
      row(id, {
        status: 'replaced',
        replacedAt: '2026-10-01T00:00:00Z',
        olderVersions: [row('deep', { status: 'replaced' })],
      });
    const [h] = parseSearchHits({
      hits: [
        row('a', {
          olderVersions: [old('o1'), old('o2'), old('o3'), old('o4')],
        }),
      ],
    })!;
    expect(h.olderVersions.map((o) => o.itemId)).toEqual(['o1', 'o2', 'o3']);
    expect(h.olderVersions[0].status).toBe('replaced');
    expect(h.olderVersions[0].replacedAt).toBe('2026-10-01T00:00:00Z');
    expect(h.olderVersions.every((o) => o.olderVersions.length === 0)).toBe(
      true
    );
  });

  it('drops bad nested rows before applying the cap', () => {
    const [h] = parseSearchHits({
      hits: [
        row('a', {
          olderVersions: [
            null,
            { itemId: 1 },
            row('o1'),
            { ...row('bad'), sourceKind: 'bogus' },
            row('o2'),
          ],
        }),
      ],
    })!;
    expect(h.olderVersions.map((o) => o.itemId)).toEqual(['o1', 'o2']);
  });
});

describe('parseSearchHits, undoable', () => {
  const row = (id: string, extra: Record<string, unknown> = {}) => ({
    itemId: id,
    snippet: `s${id}`,
    sourceKind: 'note',
    caseId: null,
    aiGenerated: false,
    ...extra,
  });

  it('is false when missing or not exactly true', () => {
    const hits = parseSearchHits({
      hits: [
        row('a', { status: 'replaced' }),
        row('b', { status: 'replaced', undoable: 'true' }),
        row('c', { status: 'replaced', undoable: 1 }),
      ],
    })!;
    expect(hits.map((h) => h.undoable)).toEqual([false, false, false]);
  });

  it('is true on a replaced hit that says so', () => {
    const [h] = parseSearchHits({
      hits: [row('a', { status: 'replaced', undoable: true })],
    })!;
    expect(h.undoable).toBe(true);
  });

  it('is never true on a current hit', () => {
    const [h] = parseSearchHits({ hits: [row('a', { undoable: true })] })!;
    expect(h.undoable).toBe(false);
  });

  it('is parsed on nested versions too', () => {
    const [h] = parseSearchHits({
      hits: [
        row('a', {
          olderVersions: [
            row('o1', { status: 'replaced', undoable: true }),
            row('o2', { status: 'replaced' }),
          ],
        }),
      ],
    })!;
    expect(h.undoable).toBe(false);
    expect(h.olderVersions.map((o) => o.undoable)).toEqual([true, false]);
  });
});

describe('canMarkOutdated', () => {
  it('only a current hit', () => {
    expect(canMarkOutdated({ status: 'current' })).toBe(true);
    expect(canMarkOutdated({ status: 'replaced' })).toBe(false);
  });
});

describe('replaceCaseFor', () => {
  it("is always the old hit's case, or null for a workspace item", () => {
    expect(replaceCaseFor({ caseId: 'case-1' })).toBe('case-1');
    expect(replaceCaseFor({ caseId: null })).toBeNull();
  });
});

describe('parseReplaceAnswer', () => {
  it('reads a boolean changed', () => {
    expect(parseReplaceAnswer({ changed: true })).toEqual({ changed: true });
    expect(parseReplaceAnswer({ changed: false, extra: 1 })).toEqual({
      changed: false,
    });
  });
  it('null on a bad shape', () => {
    expect(parseReplaceAnswer(null)).toBeNull();
    expect(parseReplaceAnswer({})).toBeNull();
    expect(parseReplaceAnswer({ changed: 'true' })).toBeNull();
    expect(parseReplaceAnswer([true])).toBeNull();
  });
});

describe('parseRememberAnswer', () => {
  it('reads a plain save: no replacement fields -> null', () => {
    expect(
      parseRememberAnswer({ itemIds: ['a', 'b'], duplicate: false })
    ).toEqual({
      itemIds: ['a', 'b'],
      duplicate: false,
      replaced: null,
      replaceError: null,
    });
  });
  it('reads a replacement that worked and one that could not mark', () => {
    expect(
      parseRememberAnswer({ itemIds: ['a'], duplicate: false, replaced: true })
    ).toEqual({
      itemIds: ['a'],
      duplicate: false,
      replaced: true,
      replaceError: null,
    });
    expect(
      parseRememberAnswer({
        itemIds: ['a'],
        duplicate: true,
        replaced: false,
        replaceError: 'TARGET_REPLACED',
      })
    ).toEqual({
      itemIds: ['a'],
      duplicate: true,
      replaced: false,
      replaceError: 'TARGET_REPLACED',
    });
  });
  it('drops non-string ids and non-boolean flags', () => {
    expect(
      parseRememberAnswer({
        itemIds: ['a', 1, null],
        duplicate: 'yes',
        replaced: 'no',
        replaceError: 5,
      })
    ).toEqual({
      itemIds: ['a'],
      duplicate: false,
      replaced: null,
      replaceError: null,
    });
  });
  it('null on a bad shape', () => {
    expect(parseRememberAnswer(null)).toBeNull();
    expect(parseRememberAnswer({ duplicate: false })).toBeNull();
    expect(parseRememberAnswer({ itemIds: 'a' })).toBeNull();
  });
});

describe('replaceErrorKey / replaceProblem', () => {
  it('maps the server codes', () => {
    expect(replaceErrorKey('ITEM_NOT_FOUND')).toBe('notFound');
    expect(replaceErrorKey('NOT_ALLOWED')).toBe('notAllowed');
    expect(replaceErrorKey('TARGET_REPLACED')).toBe('targetReplaced');
    expect(replaceErrorKey('SCOPE_INVALID')).toBe('scopeInvalid');
    expect(replaceErrorKey('ALREADY_REPLACED')).toBe('alreadyReplaced');
    expect(replaceErrorKey('DUPLICATE_NOTE')).toBe('duplicateNote');
  });
  it('anything else is the generic failure', () => {
    expect(replaceErrorKey('itemId must be a uuid')).toBe('failed');
    expect(replaceErrorKey('toString')).toBe('failed');
    expect(replaceErrorKey(null)).toBe('failed');
    expect(replaceErrorKey(404)).toBe('failed');
  });
  it('a 429 is rate limited whatever the body; otherwise the body code', () => {
    expect(replaceProblem(429, { error: 'ITEM_NOT_FOUND' })).toBe(
      'rateLimited'
    );
    expect(replaceProblem(429, null)).toBe('rateLimited');
    expect(replaceProblem(404, { error: 'ITEM_NOT_FOUND' })).toBe('notFound');
    expect(replaceProblem(409, { error: 'TARGET_REPLACED' })).toBe(
      'targetReplaced'
    );
    expect(replaceProblem(409, { error: 'ALREADY_REPLACED' })).toBe(
      'alreadyReplaced'
    );
    expect(replaceProblem(400, { error: 'SCOPE_INVALID' })).toBe(
      'scopeInvalid'
    );
    expect(replaceProblem(400, { error: 'Invalid body' })).toBe('failed');
    expect(replaceProblem(500, null)).toBe('failed');
  });
});

describe('isBrainDisabled', () => {
  it('is only the 403 brain_disabled answer', () => {
    expect(isBrainDisabled(403, { error: 'brain_disabled' })).toBe(true);
    expect(isBrainDisabled(403, { error: 'forbidden' })).toBe(false);
    expect(isBrainDisabled(500, { error: 'brain_disabled' })).toBe(false);
    expect(isBrainDisabled(403, null)).toBe(false);
  });
});
