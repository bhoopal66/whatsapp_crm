import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import type { BrainApplySummary, BrainRunRow } from './types';
import {
  actionError,
  blockingMessage,
  canRollBackTo,
  commitUrl,
  describeBotValue,
  indexFailures,
  parseTime,
  shortHash,
  summaryChips,
  updateState,
} from './view';

const HASH = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);

function summary(over: Partial<BrainApplySummary> = {}): BrainApplySummary {
  return {
    bot_changed: [],
    banks_changed: false,
    knowledge: { added: 0, changed: 0, removed: 0, unchanged: 3 },
    answers: {
      added: 0,
      changed: 0,
      removed: 0,
      unchanged: 5,
      demoted: 0,
      issues: 0,
    },
    ...over,
  };
}

function run(over: Partial<BrainRunRow> = {}): BrainRunRow {
  return {
    id: 'r1',
    kind: 'apply',
    status: 'applied',
    bundle_hash: HASH,
    bundle_commit: null,
    actor_name: null,
    created_at: '2026-12-01T10:00:00Z',
    summary: summary(),
    current: false,
    ...over,
  };
}

describe('shortHash', () => {
  it('cuts to 8 by default, any length on request, empty for null', () => {
    expect(shortHash(HASH)).toBe('aaaaaaaa');
    expect(shortHash('0123456789abcdef', 7)).toBe('0123456');
    expect(shortHash(null)).toBe('');
    expect(shortHash(undefined)).toBe('');
  });
});

describe('commitUrl', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';

  it('links a plain owner/name and a hex sha', () => {
    expect(commitUrl('bhoopal66/brain', sha)).toBe(
      `https://github.com/bhoopal66/brain/commit/${sha}`
    );
    expect(commitUrl('org.x/re_po-1', 'abc1234')).toBe(
      'https://github.com/org.x/re_po-1/commit/abc1234'
    );
  });

  it('refuses anything that could leave the commit page', () => {
    expect(commitUrl(null, sha)).toBeNull();
    expect(commitUrl('bhoopal66/brain', null)).toBeNull();
    expect(commitUrl('brain', sha)).toBeNull();
    expect(commitUrl('a/b/c', sha)).toBeNull();
    expect(commitUrl('../evil', sha)).toBeNull();
    expect(commitUrl('a/..', sha)).toBeNull();
    expect(commitUrl('evil.com/x?y', sha)).toBeNull();
    expect(commitUrl('a/b', 'not-a-sha')).toBeNull();
    expect(commitUrl('a/b', 'abc12')).toBeNull();
    expect(commitUrl('a/b', `${sha}#x`)).toBeNull();
    expect(commitUrl('a b/c', sha)).toBeNull();
  });
});

describe('parseTime', () => {
  it('parses ISO strings and rejects junk', () => {
    expect(parseTime('2026-12-01T10:00:00Z')?.toISOString()).toBe(
      '2026-12-01T10:00:00.000Z'
    );
    expect(parseTime('nope')).toBeNull();
    expect(parseTime(null)).toBeNull();
    expect(parseTime('')).toBeNull();
  });
});

describe('updateState', () => {
  const applied = {
    hash: HASH,
    commit: null,
    at: '2026-12-01T10:00:00Z',
    by_name: null,
    managed: [],
  };
  const ok = (hash: string) => ({
    state: 'ok' as const,
    hash,
    counts: { knowledge: 1, answers: 2, tests: 3 },
    sections: [],
  });

  it('compares the applied hash with a valid bundle', () => {
    expect(updateState(applied, ok(HASH))).toBe('up_to_date');
    expect(updateState(applied, ok(OTHER))).toBe('update_available');
  });

  it('says nothing without an applied version or a valid bundle', () => {
    expect(updateState(null, ok(HASH))).toBeNull();
    expect(updateState(applied, null)).toBeNull();
    expect(
      updateState(applied, { state: 'missing', detail: 'no file' })
    ).toBeNull();
    expect(
      updateState(applied, { state: 'invalid', hash: HASH, issues: [] })
    ).toBeNull();
  });
});

describe('summaryChips', () => {
  it('gives no chips for an unchanged run or no summary', () => {
    expect(summaryChips(summary())).toEqual([]);
    expect(summaryChips(null)).toEqual([]);
  });

  it('lists each changed section with its counts', () => {
    const chips = summaryChips(
      summary({
        bot_changed: ['system_prompt', 'strict_grounding'],
        banks_changed: true,
        knowledge: { added: 1, changed: 2, removed: 0, unchanged: 4 },
        answers: {
          added: 0,
          changed: 3,
          removed: 1,
          unchanged: 2,
          demoted: 2,
          issues: 0,
        },
      })
    );
    expect(chips).toEqual([
      {
        key: 'summary.knowledge',
        values: { added: 1, changed: 2, removed: 0 },
      },
      { key: 'summary.answers', values: { added: 0, changed: 3, removed: 1 } },
      { key: 'summary.demoted', values: { count: 2 } },
      { key: 'summary.banks' },
      { key: 'summary.bot', values: { count: 2 } },
    ]);
  });
});

describe('indexFailures', () => {
  it('reads the failed index list, empty when absent', () => {
    expect(indexFailures(summary())).toEqual([]);
    expect(indexFailures(null)).toEqual([]);
    const failed = [{ key: 'fees', error: 'timeout' }];
    expect(
      indexFailures(summary({ index: { ok: 2, failed, words_only: false } }))
    ).toEqual(failed);
  });
});

describe('canRollBackTo', () => {
  const OTHER = 'b'.repeat(64);
  it('offers only applied, non-current runs', () => {
    expect(canRollBackTo(run(), OTHER)).toBe(true);
    expect(canRollBackTo(run({ kind: 'rollback' }), OTHER)).toBe(true);
    expect(canRollBackTo(run(), null)).toBe(true);
    expect(canRollBackTo(run({ current: true }), OTHER)).toBe(false);
    expect(canRollBackTo(run({ status: 'failed' }), OTHER)).toBe(false);
  });

  it('hides an older run whose bundle is already the applied one', () => {
    // After a repair or a rollback an earlier run of the same bundle is
    // no longer `current`, yet rolling back to it would change nothing.
    expect(canRollBackTo(run(), HASH)).toBe(false);
    expect(canRollBackTo(run({ kind: 'rollback' }), HASH)).toBe(false);
  });
});

describe('describeBotValue', () => {
  it('shows null and wrong shapes as not set', () => {
    expect(describeBotValue('system_prompt', null)).toEqual({ kind: 'unset' });
    expect(describeBotValue('handoff_message', undefined)).toEqual({
      kind: 'unset',
    });
    expect(describeBotValue('strict_grounding', 'yes')).toEqual({
      kind: 'unset',
    });
    expect(describeBotValue('escalation_keywords', 'x')).toEqual({
      kind: 'unset',
    });
    expect(describeBotValue('sensitive_data_reply', '   ')).toEqual({
      kind: 'unset',
    });
  });

  it('describes each field by its kind', () => {
    expect(describeBotValue('strict_grounding', false)).toEqual({
      kind: 'bool',
      on: false,
    });
    expect(
      describeBotValue('escalation_keywords', ['lawyer', 3, 'complaint'])
    ).toEqual({ kind: 'chips', items: ['lawyer', 'complaint'] });
    expect(describeBotValue('system_prompt', 'Be kind.')).toEqual({
      kind: 'long',
      text: 'Be kind.',
      chars: 8,
    });
    expect(describeBotValue('handoff_message', 'One moment')).toEqual({
      kind: 'text',
      text: 'One moment',
    });
  });
});

describe('blockingMessage', () => {
  it('explains known reasons and passes unknown ones through', () => {
    expect(blockingMessage('no_ai_config')).toEqual({
      key: 'blocking.no_ai_config',
    });
    expect(blockingMessage('mystery')).toEqual({
      key: 'blocking.unknown',
      reason: 'mystery',
    });
  });
});

describe('actionError', () => {
  it('maps every contract code to a message', () => {
    expect(actionError(409, 'stale')).toEqual({
      key: 'errors.stale',
      reload: true,
    });
    expect(actionError(409, 'bundle_changed')).toEqual({
      key: 'errors.bundleChanged',
      reload: true,
    });
    expect(actionError(422, 'invalid_bundle')).toEqual({
      key: 'errors.invalidBundle',
      reload: true,
    });
    expect(actionError(400, 'no_ai_config')).toEqual({
      key: 'errors.noAiConfig',
      reload: false,
    });
    expect(actionError(503, 'not_configured').key).toBe('errors.notConfigured');
    expect(actionError(503, 'not_allowed').key).toBe('errors.notAllowed');
    expect(actionError(503, 'no_bundle')).toEqual({
      key: 'errors.noBundle',
      reload: true,
    });
    expect(actionError(404, 'run_not_found')).toEqual({
      key: 'errors.runNotFound',
      reload: true,
    });
  });

  it('names only keys that exist in the AiBrain catalogue', () => {
    const en = JSON.parse(
      readFileSync(join(process.cwd(), 'messages', 'en.json'), 'utf8')
    ).AiBrain;
    const has = (key: string | null) =>
      typeof key === 'string' &&
      typeof key
        .split('.')
        .reduce<unknown>(
          (node, part) =>
            node && typeof node === 'object'
              ? (node as Record<string, unknown>)[part]
              : undefined,
          en
        ) === 'string';
    for (const code of [
      'stale',
      'bundle_changed',
      'invalid_bundle',
      'no_ai_config',
      'not_configured',
      'not_allowed',
      'no_bundle',
      'run_not_found',
    ]) {
      expect(has(actionError(400, code).key), code).toBe(true);
    }
    expect(has(actionError(429, undefined).key)).toBe(true);
    expect(has('errors.generic')).toBe(true);
    expect(has(blockingMessage('no_ai_config').key)).toBe(true);
    expect(has(blockingMessage('other').key)).toBe(true);
    const chips = summaryChips(
      summary({
        bot_changed: ['system_prompt'],
        banks_changed: true,
        knowledge: { added: 1, changed: 0, removed: 0, unchanged: 0 },
        answers: {
          added: 1,
          changed: 0,
          removed: 0,
          unchanged: 0,
          demoted: 1,
          issues: 0,
        },
      })
    );
    expect(chips).toHaveLength(5);
    for (const chip of chips) expect(has(chip.key), chip.key).toBe(true);
  });

  it('leaves unknown codes to the caller and reloads only when stale', () => {
    expect(actionError(500, 'boom')).toEqual({ key: null, reload: false });
    expect(actionError(500, undefined)).toEqual({ key: null, reload: false });
    expect(actionError(409, 42)).toEqual({ key: null, reload: true });
  });

  it('names the rate limit, whose 429 body carries no code', () => {
    expect(actionError(429, undefined)).toEqual({
      key: 'errors.rateLimited',
      reload: false,
    });
    expect(actionError(429, 'boom').key).toBe('errors.rateLimited');
    expect(actionError(429, 'stale').key).toBe('errors.stale');
  });
});
