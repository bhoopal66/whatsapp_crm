/**
 * What an automatic call review (413) needs before one can run: a
 * speech-to-text service on our own network, and the workspace's AI. The
 * job stops on what is missing; the screen tells an admin before they
 * switch the reviews on. Server-only: `ai` carries the decrypted key.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { loadAiConfig } from '@/lib/ai/config';
import type { AiConfig } from '@/lib/ai/types';
import {
  readTranscribeConfig,
  staysInHouse,
  type TranscribeConfig,
} from '@/lib/pbx/transcribe';

import type { AutoReviewPause } from './auto-types';

export type AutoReviewSetup =
  | { blocked: null; speech: TranscribeConfig; ai: AiConfig }
  | {
      blocked: Extract<
        AutoReviewPause,
        'speech_not_set_up' | 'speech_not_own' | 'ai_off' | 'ai_key'
      >;
      /** The workspace's AI when it is usable and only speech is missing. */
      ai: AiConfig | null;
    };

/** Throws only when the database does not answer. */
export async function readAutoReviewSetup(
  db: SupabaseClient,
  accountId: string,
  deps: {
    env?: Record<string, string | undefined>;
    loadConfig?: typeof loadAiConfig;
  } = {}
): Promise<AutoReviewSetup> {
  let ai: AiConfig | null = null;
  let keyUnreadable = false;
  try {
    ai = await (deps.loadConfig ?? loadAiConfig)(db, accountId);
  } catch (err) {
    // A database error (PostgREST's carry `details`) says nothing about
    // the key; anything else is the saved key not decrypting.
    if (err && typeof err === 'object' && 'details' in err) throw err;
    keyUnreadable = true;
  }
  const speech = readTranscribeConfig(deps.env ?? process.env);
  if (!speech) return { blocked: 'speech_not_set_up', ai };
  if (!staysInHouse(speech)) return { blocked: 'speech_not_own', ai };
  if (!ai) return { blocked: keyUnreadable ? 'ai_key' : 'ai_off', ai };
  return { blocked: null, speech, ai };
}
