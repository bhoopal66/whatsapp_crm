// ============================================================
// /api/conversion/settings — the conversion chance switch (migration 387).
//   GET -> `{ settings, capabilities }`: the workspace's row (off when
//          never saved) read with the caller's RLS client (every member
//          may read), and whether the sidecar and an OpenAI key are there.
//   PUT `{ enabled, expectedUpdatedAt }` -> `{ settings }`. Owners and
//          admins: conversion_settings_set decides (NOT_ALLOWED 403,
//          INVALID 422, STALE 409).
// ============================================================

import { NextResponse } from 'next/server';

import {
  getCurrentAccount,
  requireRole,
  toErrorResponse,
} from '@/lib/auth/account';
import { conversionServerConfig } from '@/lib/conversion/client';
import { hasOpenAiKey } from '@/lib/conversion/server';
import {
  conversionSettingsFromRow,
  parseConversionSettingsBody,
} from '@/lib/conversion/settings';

const NO_STORE = { 'Cache-Control': 'no-store' };

const REFUSALS: Record<string, { status: number; error: string }> = {
  NOT_ALLOWED: { status: 403, error: 'Not allowed' },
  INVALID: { status: 422, error: 'A value is missing or out of range' },
  STALE: { status: 409, error: 'Someone else saved these settings' },
};

export async function GET() {
  try {
    const ctx = await getCurrentAccount();
    const { data, error } = await ctx.supabase
      .from('conversion_settings')
      .select('enabled, updated_at')
      .eq('account_id', ctx.accountId)
      .maybeSingle();
    if (error) throw new Error(`conversion_settings read: ${error.code}`);
    return NextResponse.json(
      {
        settings: conversionSettingsFromRow(data),
        capabilities: {
          configured: conversionServerConfig() !== null,
          openAiKey: await hasOpenAiKey(ctx.accountId),
        },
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
    const body = parseConversionSettingsBody(
      await request.json().catch(() => null)
    );
    if (!body)
      return NextResponse.json(
        { error: REFUSALS.INVALID.error, code: 'INVALID' },
        { status: 422 }
      );
    const { data, error } = await ctx.supabase.rpc('conversion_settings_set', {
      p_enabled: body.enabled,
      p_expected_updated_at: body.expectedUpdatedAt,
    });
    if (error) {
      const refusal = REFUSALS[error.hint ?? ''];
      if (refusal)
        return NextResponse.json(
          { error: refusal.error, code: error.hint },
          { status: refusal.status }
        );
      throw new Error(`conversion_settings_set: ${error.code}`);
    }
    return NextResponse.json(
      {
        settings: conversionSettingsFromRow(
          Array.isArray(data) ? data[0] : data
        ),
      },
      { headers: NO_STORE }
    );
  } catch (err) {
    return toErrorResponse(err);
  }
}
