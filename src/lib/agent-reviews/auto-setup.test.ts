// What stops automatic call reviews before the first one: no speech
// service, one outside our network, the workspace's AI off, its key
// unreadable. A database that does not answer is none of these.
import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';

import type { AiConfig } from '@/lib/ai/types';

import { readAutoReviewSetup } from './auto-setup';

const DB = {} as SupabaseClient;
const AI = { provider: 'deepseek', model: 'deepseek-chat' } as AiConfig;
const SPEECH = { CALL_TRANSCRIBE_URL: 'http://127.0.0.1:8092' };
const read = (
  env: Record<string, string>,
  loadConfig: () => Promise<AiConfig | null>
) => readAutoReviewSetup(DB, 'acc', { env, loadConfig: vi.fn(loadConfig) });

describe('readAutoReviewSetup', () => {
  it('is ready with a speech service of our own and the AI on', async () => {
    expect(await read(SPEECH, async () => AI)).toMatchObject({
      blocked: null,
      ai: AI,
      speech: { baseUrl: 'http://127.0.0.1:8092' },
    });
  });

  it('names a missing speech service first, and still says which AI', async () => {
    expect(await read({}, async () => AI)).toEqual({
      blocked: 'speech_not_set_up',
      ai: AI,
    });
    expect(await read({}, async () => null)).toMatchObject({
      blocked: 'speech_not_set_up',
    });
  });

  it.each(['https://api.openai.com', 'https://stt.example.com'])(
    'never sends a recording to %s',
    async (url) => {
      expect(
        await read({ CALL_TRANSCRIBE_URL: url }, async () => AI)
      ).toMatchObject({ blocked: 'speech_not_own' });
    }
  );

  it('tells the AI being off from its key not being readable', async () => {
    expect(await read(SPEECH, async () => null)).toMatchObject({
      blocked: 'ai_off',
    });
    expect(
      await read(SPEECH, async () => {
        throw new Error('Unsupported state or unable to authenticate data');
      })
    ).toMatchObject({ blocked: 'ai_key' });
  });

  it('does not take a database error for either', async () => {
    const down = { code: '57014', message: 'timeout', details: null, hint: '' };
    await expect(
      read(SPEECH, async () => {
        throw down;
      })
    ).rejects.toBe(down);
  });
});
