/**
 * The real ports of the document reader (tick.ts): the service-role
 * client for the 386 RPCs and storage, the case-file byte reader
 * (own-account objects only), the PDF text layer, Tesseract, Jev, the
 * workspace's AI vision and the enhancement sidecar. Server only.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { loadAiConfig } from '@/lib/ai/config';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { readDocument } from '@/lib/case-files/bytes';
import { extractReviewText } from '@/lib/case-review/extract';
import { insightsAvailable } from '@/lib/insights/settings';
import { getDecisionLayer } from '@/lib/typesafe';

import { enhanceConfigFromEnv, enhanceImage, enhancedPath } from './enhance';
import { ENHANCED_LIMITS, ORIGINAL_LIMITS, ocrImage } from './ocr';
import {
  runDocReadingTick,
  type ClaimedReading,
  type DocReadingPorts,
  type TickOutcome,
} from './tick';
import { prepareForVision, visionRead } from './vision';

export function docReadingPorts(
  admin: SupabaseClient = supabaseAdmin()
): DocReadingPorts {
  return {
    async claim(limit) {
      const { data, error } = await admin.rpc('doc_reading_claim', {
        p_limit: limit,
      });
      if (error) throw new Error(`doc_reading_claim: ${error.code}`);
      return (Array.isArray(data) ? data : []) as ClaimedReading[];
    },
    async settle(item, outcome, result, err) {
      const { error } = await admin.rpc('doc_reading_settle', {
        p_id: item.id,
        p_claimed_at: item.claimed_at,
        p_outcome: outcome,
        p_result: result,
        p_error: err,
      });
      if (error) throw new Error(`doc_reading_settle: ${error.code}`);
    },
    readBytes: (item) =>
      readDocument(
        {
          accountId: item.account_id,
          mediaUrl: item.media_url,
          storageBucket: item.storage_bucket,
          storagePath: item.storage_path,
          id: item.document_id,
          sha256: item.sha256,
        },
        { storage: admin.storage }
      ),
    async pdfText(bytes) {
      const r = await extractReviewText(bytes, 'application/pdf');
      return r.ok
        ? { ok: true, text: r.text }
        : { ok: false, reason: r.reason };
    },
    ocr: (bytes, opts) =>
      ocrImage(bytes, {
        limits: opts?.enhanced ? ENHANCED_LIMITS : ORIGINAL_LIMITS,
      }),
    jevAvailable: (accountId) => insightsAvailable(accountId),
    async judge(input) {
      const layer = getDecisionLayer();
      if (!layer) return { kind: 'unavailable' };
      try {
        const j = await layer.docRead(input);
        return j.ok
          ? {
              kind: 'judged',
              judgment: {
                readability: j.readability,
                p: j.pReadability,
                typeIndex: j.typeIndex,
                pType: j.pType,
              },
            }
          : { kind: 'failed' };
      } catch {
        return { kind: 'failed' };
      }
    },
    async vision(accountId, image, opts) {
      let config;
      try {
        config = await loadAiConfig(admin, accountId, { requireActive: false });
      } catch {
        return { ok: false, reason: 'no_key' };
      }
      return visionRead(config, image, {
        prepare: (b) =>
          prepareForVision(
            b,
            opts?.enhanced ? ENHANCED_LIMITS.maxInputPixels : undefined
          ),
      });
    },
    enhanceConfigured: () => enhanceConfigFromEnv() !== null,
    enhance: (image, opts) => enhanceImage(image, opts),
    async storeEnhanced(item, png) {
      const path = enhancedPath(item.account_id, item.document_id);
      try {
        const { error } = await admin.storage
          .from('chat-media')
          .upload(path, png, { contentType: 'image/png', upsert: true });
        return error ? null : path;
      } catch {
        return null;
      }
    },
    now: () => Date.now(),
  };
}

/** One tick with the real ports. Never throws. */
export function runDocReadingTickNow(): Promise<TickOutcome> {
  return runDocReadingTick(docReadingPorts());
}
