/**
 * GET/PUT /api/notetaker/settings (admin+): the workspace's note taker,
 * its Vexa server (migration 342). The key goes in, never out: the answer
 * says only whether one is saved (`hasKey`).
 */
import { NextResponse } from 'next/server';

import { requireRole } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/ai/admin-client';
import { badRequest, notetakerError } from '@/lib/notetaker/http';
import {
  loadNotetakerSettings,
  parseSettingsInput,
  saveNotetakerSettings,
  toView,
} from '@/lib/notetaker/settings';

const INPUT_WORDS: Record<string, string> = {
  invalid_body: 'Send the settings as JSON',
  invalid_enabled: 'enabled must be true or false',
  invalid_url: 'Enter the server address, starting with https:// or http://',
  invalid_key: 'Enter the API key from the Vexa server',
  invalid_bot_name: 'Enter a bot name of 1 to 100 characters',
};

export async function GET() {
  try {
    const { accountId } = await requireRole('admin');
    const settings = await loadNotetakerSettings(supabaseAdmin(), accountId);
    return NextResponse.json({ settings: toView(settings) });
  } catch (err) {
    return notetakerError(err);
  }
}

export async function PUT(request: Request) {
  try {
    const { accountId, userId } = await requireRole('admin');
    const input = parseSettingsInput(await request.json().catch(() => null));
    if (typeof input === 'string')
      return badRequest(input, INPUT_WORDS[input] ?? 'Check the settings');
    const admin = supabaseAdmin();
    await saveNotetakerSettings(admin, accountId, userId, input);
    const settings = await loadNotetakerSettings(admin, accountId);
    return NextResponse.json({ settings: toView(settings) });
  } catch (err) {
    return notetakerError(err);
  }
}
