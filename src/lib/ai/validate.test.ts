import { afterEach, describe, it, expect, vi } from 'vitest';
import type { AiConfig } from './types';
import {
  MAX_MODEL_ID_LENGTH,
  parseAiAgentV2Settings,
  validateAiCredentials,
} from './validate';

describe('validateAiCredentials', () => {
  afterEach(() => vi.unstubAllGlobals());
  const config = { provider: 'openai', model: 'm', apiKey: 'k' } as AiConfig;
  const answer = (ok: boolean, status: number, body: unknown) =>
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({ ok, status, json: async () => body })
    );

  it('a cut-off answer proves the key and the model', async () => {
    answer(true, 200, {
      choices: [{ message: { content: 'OK' }, finish_reason: 'length' }],
    });
    await expect(validateAiCredentials(config)).resolves.toBeUndefined();
  });

  it('a refused key still fails', async () => {
    answer(false, 401, {});
    await expect(validateAiCredentials(config)).rejects.toMatchObject({
      code: 'invalid_key',
    });
  });
});

describe('parseAiAgentV2Settings', () => {
  it('leaves absent fields out, so a partial save changes nothing', () => {
    expect(parseAiAgentV2Settings({ model: 'gpt-x' })).toEqual({
      ok: true,
      values: {},
    });
  });

  it('accepts every field', () => {
    expect(
      parseAiAgentV2Settings({
        model_small: '  gpt-5.4-nano ',
        model_large: 'gpt-5.5',
        model_routing: false,
        pause_on_agent_reply: true,
        auto_resume_minutes: 60,
        guardrail_retry: false,
        reply_on_all_numbers: true,
      })
    ).toEqual({
      ok: true,
      values: {
        model_small: 'gpt-5.4-nano',
        model_large: 'gpt-5.5',
        model_routing: false,
        pause_on_agent_reply: true,
        auto_resume_minutes: 60,
        guardrail_retry: false,
        reply_on_all_numbers: true,
      },
    });
  });

  it('reads a blank or null tier model as null (use `model`)', () => {
    expect(
      parseAiAgentV2Settings({ model_small: '   ', model_large: null })
    ).toEqual({ ok: true, values: { model_small: null, model_large: null } });
  });

  it('rejects a tier model that is too long or not a string', () => {
    expect(
      parseAiAgentV2Settings({
        model_large: 'x'.repeat(MAX_MODEL_ID_LENGTH + 1),
      }).ok
    ).toBe(false);
    expect(parseAiAgentV2Settings({ model_small: 3 }).ok).toBe(false);
  });

  it('rejects a non-boolean switch', () => {
    expect(parseAiAgentV2Settings({ model_routing: 'yes' }).ok).toBe(false);
    expect(parseAiAgentV2Settings({ pause_on_agent_reply: 1 }).ok).toBe(false);
    expect(parseAiAgentV2Settings({ guardrail_retry: null }).ok).toBe(false);
    expect(parseAiAgentV2Settings({ reply_on_all_numbers: 'on' }).ok).toBe(
      false
    );
  });

  it('bounds auto_resume_minutes to 5..10080 whole minutes, or null', () => {
    for (const ok of [null, 5, 10080]) {
      expect(parseAiAgentV2Settings({ auto_resume_minutes: ok })).toEqual({
        ok: true,
        values: { auto_resume_minutes: ok },
      });
    }
    for (const bad of [4, 10081, 30.5, '60', -1]) {
      expect(parseAiAgentV2Settings({ auto_resume_minutes: bad }).ok).toBe(
        false
      );
    }
  });
});

describe('parseAiAgentV2Settings escalation message (migration 396)', () => {
  it('saves it trimmed, blank as null, and leaves it out when absent', () => {
    expect(parseAiAgentV2Settings({ escalation_message: '  Sorry  ' })).toEqual(
      {
        ok: true,
        values: { escalation_message: 'Sorry' },
      }
    );
    expect(parseAiAgentV2Settings({ escalation_message: ' ' })).toEqual({
      ok: true,
      values: { escalation_message: null },
    });
    expect(parseAiAgentV2Settings({})).toEqual({ ok: true, values: {} });
  });

  it('refuses a non-string and an over-long line', () => {
    expect(parseAiAgentV2Settings({ escalation_message: 5 }).ok).toBe(false);
    expect(
      parseAiAgentV2Settings({ escalation_message: 'x'.repeat(1001) }).ok
    ).toBe(false);
  });
});

describe('parseAiAgentV2Settings approved answers (migration 081)', () => {
  it('accepts the three fields, trimming the reply', () => {
    expect(
      parseAiAgentV2Settings({
        answer_mode: 'approved',
        approved_min_score: 0.5,
        sensitive_data_reply: '  Please do not share that.  ',
      })
    ).toEqual({
      ok: true,
      values: {
        answer_mode: 'approved',
        approved_min_score: 0.5,
        sensitive_data_reply: 'Please do not share that.',
      },
    });
  });

  it('reads a blank or null sensitive-data reply as off', () => {
    for (const raw of ['', '   ', null]) {
      expect(parseAiAgentV2Settings({ sensitive_data_reply: raw })).toEqual({
        ok: true,
        values: { sensitive_data_reply: null },
      });
    }
  });

  it('rejects a bad mode, an out-of-range score and an over-long reply', () => {
    expect(parseAiAgentV2Settings({ answer_mode: 'other' }).ok).toBe(false);
    expect(parseAiAgentV2Settings({ answer_mode: null }).ok).toBe(false);
    for (const bad of [0.49, 1, 0.995, '0.8', null, NaN]) {
      expect(parseAiAgentV2Settings({ approved_min_score: bad }).ok).toBe(
        false
      );
    }
    expect(parseAiAgentV2Settings({ approved_min_score: 0.99 }).ok).toBe(true);
    expect(parseAiAgentV2Settings({ sensitive_data_reply: 5 }).ok).toBe(false);
    expect(
      parseAiAgentV2Settings({ sensitive_data_reply: 'x'.repeat(1001) }).ok
    ).toBe(false);
    expect(
      parseAiAgentV2Settings({ sensitive_data_reply: 'x'.repeat(1000) }).ok
    ).toBe(true);
  });
});

describe('parseAiAgentV2Settings owner drafts (migration 432)', () => {
  it('takes null (off) or 5..1440 whole minutes, and leaves it out when absent', () => {
    for (const ok of [null, 5, 30, 1440]) {
      expect(parseAiAgentV2Settings({ owner_draft_minutes: ok })).toEqual({
        ok: true,
        values: { owner_draft_minutes: ok },
      });
    }
    expect(parseAiAgentV2Settings({})).toEqual({ ok: true, values: {} });
  });

  it('refuses what the CHECK would refuse, and a number sent as text', () => {
    for (const bad of [4, 1441, 2.5, '30', -1, true]) {
      const parsed = parseAiAgentV2Settings({ owner_draft_minutes: bad });
      expect(parsed).toEqual({
        ok: false,
        error: expect.stringContaining('owner_draft_minutes'),
      });
    }
  });
});

describe('parseAiAgentV2Settings reply proof (migration 439)', () => {
  it('takes the switch and null or in-range whole limits', () => {
    expect(
      parseAiAgentV2Settings({
        reply_proof: true,
        reply_proof_max_words: 10,
        reply_proof_max_questions: 0,
      })
    ).toEqual({
      ok: true,
      values: {
        reply_proof: true,
        reply_proof_max_words: 10,
        reply_proof_max_questions: 0,
      },
    });
    expect(
      parseAiAgentV2Settings({
        reply_proof_max_words: null,
        reply_proof_max_questions: 5,
      })
    ).toEqual({
      ok: true,
      values: { reply_proof_max_words: null, reply_proof_max_questions: 5 },
    });
  });

  it('refuses what the CHECKs would refuse', () => {
    for (const [key, bad] of [
      ['reply_proof_max_words', 9],
      ['reply_proof_max_words', 501],
      ['reply_proof_max_words', '60'],
      ['reply_proof_max_questions', 6],
      ['reply_proof_max_questions', 1.5],
      ['reply_proof', 'yes'],
    ] as const) {
      expect(parseAiAgentV2Settings({ [key]: bad })).toEqual({
        ok: false,
        error: expect.stringContaining(key),
      });
    }
  });
});
