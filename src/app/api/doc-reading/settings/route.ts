// ============================================================
// /api/doc-reading/settings — customer document reading switches
// (migration 386).
//   GET -> `{ settings, capabilities }`: the workspace's row (all off,
//          pre-filled, when never saved) read with the caller's RLS
//          client (every member may read), and what this server can do
//          (Jev, an AI key, the enhancement sidecar, own language data).
//   PUT `{ enabled, aiVision, enhance, creativity, factor,
//          expectedUpdatedAt }` -> `{ settings }`. Owners and admins:
//          doc_reading_settings_set decides (NOT_ALLOWED 403, INVALID
//          422, STALE 409).
// ============================================================

import { NextResponse } from 'next/server';

import { supabaseAdmin } from '@/lib/ai/admin-client';
import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { enhanceConfigFromEnv } from '@/lib/doc-reading/enhance';
import { ocrPathsFromEnv } from '@/lib/doc-reading/ocr';
import {
  parseSettingsBody,
  settingsFromRow,
  type DocReadingCapabilities,
} from '@/lib/doc-reading/settings';
import { insightsAvailable } from '@/lib/insights/settings';

const NO_STORE = { 'Cache-Control': 'no-store' };

const REFUSALS: Record<string, { status: number; error: string }> = {
  NOT_ALLOWED: { status: 403, error: 'Not allowed' },
  INVALID: { status: 422, error: 'A value is missing or out of range' },
  STALE: { status: 409, error: 'Someone else saved these settings' },
};

/** Whether the workspace has an AI provider key (the service role reads it; the key never leaves). */
async function hasAiKey(accountId: string): Promise<boolean> {
  try {
    const { data, error } = await supabaseAdmin()
      .from('ai_configs')
      .select('account_id')
      .eq('account_id', accountId)
      .not('api_key', 'is', null)
      .maybeSingle();
    return !error && !!data;
  } catch {
    return false;
  }
}

async function capabilities(
  accountId: string
): Promise<DocReadingCapabilities> {
  return {
    jev: insightsAvailable(accountId),
    aiKey: await hasAiKey(accountId),
    enhancer: enhanceConfigFromEnv() !== null,
    ownLanguageData: ocrPathsFromEnv().langPath !== undefined,
  };
}

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const { data, error } = await ctx.supabase
      .from('doc_reading_settings')
      .select(
        'enabled, ai_vision, enhance, enhance_creativity, enhance_factor, updated_at'
      )
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    if (error) throw new Error(`doc_reading_settings read: ${error.code}`);
    return NextResponse.json(
      {
        settings: settingsFromRow(data),
        capabilities: await capabilities(ctx.accountId),
      },
      { headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}

export async function PUT(request: Request) {
  try {
    const ctx = await requireRole('admin');
    const body = parseSettingsBody(await request.json().catch(() => null));
    if (!body)
      return NextResponse.json(
        { error: REFUSALS.INVALID.error, code: 'INVALID' },
        { status: 422 }
      );
    const { data, error } = await ctx.supabase.rpc('doc_reading_settings_set', {
      p_enabled: body.enabled,
      p_ai_vision: body.aiVision,
      p_enhance: body.enhance,
      p_creativity: body.creativity,
      p_factor: body.factor,
      p_expected_updated_at: body.expectedUpdatedAt,
    });
    if (error) {
      const refusal = REFUSALS[error.hint ?? ''];
      if (refusal)
        return NextResponse.json(
          { error: refusal.error, code: error.hint },
          { status: refusal.status }
        );
      throw new Error(`doc_reading_settings_set: ${error.code}`);
    }
    return NextResponse.json(
      { settings: settingsFromRow(Array.isArray(data) ? data[0] : data) },
      { headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
