import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { DESK_REFUSALS, DeskRefusedError } from './store';
import {
  agreementShare,
  readSuggestionAgreement,
  recordSuggestionOutcome,
  recordSuggestionShown,
  type SuggestionAgreement,
} from './suggestion-agreement';

const SQL = readFileSync(
  join(process.cwd(), 'supabase/migrations/341_desk_suggestion_agreement.sql'),
  'utf8'
);
const zero: SuggestionAgreement = {
  since: '',
  until: '',
  shown: 0,
  sameCase: 0,
  differentCase: 0,
  newCase: 0,
  rejected: 0,
};

describe('suggestion agreement records', () => {
  it('never throw when the record fails or the call rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const failing = {
      rpc: vi.fn().mockResolvedValue({ error: { code: 'x' } }),
    };
    const throwing = { rpc: vi.fn().mockRejectedValue(new Error('down')) };
    for (const db of [failing, throwing]) {
      await expect(
        recordSuggestionShown(db as never, 'u', 'a', 't', 'c')
      ).resolves.toBeUndefined();
      await expect(
        recordSuggestionOutcome(db as never, 'u', 'a', 't')
      ).resolves.toBeUndefined();
    }
    expect(throwing.rpc).toHaveBeenCalledWith('desk_suggestion_outcome', {
      p_actor: 'u',
      p_account: 'a',
      p_tray: 't',
    });
    warn.mockRestore();
  });
});

describe('agreementShare', () => {
  it('is the share filed on the suggested case, null with nothing decided', () => {
    expect(agreementShare({ ...zero, shown: 3 })).toBeNull();
    expect(agreementShare({ ...zero, sameCase: 3, differentCase: 1 })).toBe(
      0.75
    );
    expect(
      agreementShare({ ...zero, sameCase: 1, newCase: 1, rejected: 2 })
    ).toBe(0.25);
  });
});

describe('readSuggestionAgreement', () => {
  it('maps the counts', async () => {
    const db = {
      rpc: vi.fn().mockResolvedValue({
        data: {
          since: 's',
          until: 'u',
          shown: 5,
          same_case: 2,
          different_case: 1,
          new_case: 0,
          rejected: 1,
        },
        error: null,
      }),
    };
    expect(await readSuggestionAgreement(db as never, 'u', 'a')).toEqual({
      since: 's',
      until: 'u',
      shown: 5,
      sameCase: 2,
      differentCase: 1,
      newCase: 0,
      rejected: 1,
    });
  });

  it('turns the SQL refusal into a desk refusal', async () => {
    const db = {
      rpc: vi.fn().mockResolvedValue({
        data: null,
        error: { hint: 'NOT_ALLOWED', code: '23514' },
      }),
    };
    await expect(
      readSuggestionAgreement(db as never, 'u', 'a')
    ).rejects.toBeInstanceOf(DeskRefusedError);
  });

  it('every hint migration 341 raises is a known refusal', () => {
    const hints = [...SQL.matchAll(/desk_refuse\('[^']+', '([A-Z_]+)'/g)].map(
      (x) => x[1]
    );
    expect(hints.length).toBeGreaterThan(0);
    for (const h of hints) expect(DESK_REFUSALS).toContain(h);
  });
});
