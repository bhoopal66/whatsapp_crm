// GET /api/desk/judge/settings — Jev on the case desk for this workspace
// (migration 247): `{ settings, configured }`, staff. `configured` says
// whether this server has Jev set up at all (JEV_ENABLED and a key).
// PUT — owners and admins, version-checked (409 STALE: reload):
// `{ enabled, mode: 'shadow' | 'live', strongMin, possibleMin, marginMin,
//    targetPrecision, thresholds?, resetDemotions?, expectedUpdatedAt }`
// -> `{ settings }`. Off by default; the first mode is shadow.
import { NextResponse } from 'next/server';

import { assertSalesAccess, getCurrentAccount } from '@/lib/auth/account';
import { DeskBadRequest, readJson } from '@/lib/desk/http';
import type { JudgeSettings } from '@/lib/judge/bands';
import { judgeErrorResponse } from '@/lib/judge/http';
import { readJevConfig } from '@/lib/judge/jev';
import { JudgeStore } from '@/lib/judge/store';
import { supabaseAdmin } from '@/lib/submission-groups/server';

export async function GET() {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const settings = await new JudgeStore(supabaseAdmin()).settings(
      ctx.userId,
      ctx.accountId
    );
    return NextResponse.json({ settings, configured: readJevConfig().ok });
  } catch (err) {
    return judgeErrorResponse(err, 'settings');
  }
}

const unit = (v: unknown, name: string): number => {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1)
    throw new DeskBadRequest(`${name} must be a number from 0 to 1`);
  return v;
};

function thresholds(v: unknown): JudgeSettings['thresholds'] {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v))
    throw new DeskBadRequest('thresholds must be an object');
  const out: JudgeSettings['thresholds'] = {};
  for (const [q, o] of Object.entries(v as Record<string, unknown>)) {
    if (!/^j[0-9]{1,2}_[a-z_]{1,40}$/.test(q) || !o || typeof o !== 'object')
      throw new DeskBadRequest('thresholds: question id -> object');
    const t: Record<string, number> = {};
    for (const [k, n] of Object.entries(o as Record<string, unknown>)) {
      if (k !== 'strong' && k !== 'possible' && k !== 'margin')
        throw new DeskBadRequest('thresholds: strong, possible or margin');
      t[k] = unit(n, `thresholds.${q}.${k}`);
    }
    out[q] = t;
  }
  return out;
}

export async function PUT(request: Request) {
  try {
    const ctx = assertSalesAccess(await getCurrentAccount());
    const body = await readJson(request);
    if (typeof body.enabled !== 'boolean')
      throw new DeskBadRequest('enabled must be true or false');
    if (body.mode !== 'shadow' && body.mode !== 'live')
      throw new DeskBadRequest('mode must be shadow or live');
    const expected = body.expectedUpdatedAt;
    if (expected !== null && typeof expected !== 'string')
      throw new DeskBadRequest('expectedUpdatedAt is required');
    const store = new JudgeStore(supabaseAdmin());
    await store.setSettings(ctx.userId, ctx.accountId, {
      enabled: body.enabled,
      mode: body.mode,
      strongMin: unit(body.strongMin, 'strongMin'),
      possibleMin: unit(body.possibleMin, 'possibleMin'),
      marginMin: unit(body.marginMin, 'marginMin'),
      targetPrecision: unit(body.targetPrecision, 'targetPrecision'),
      thresholds: thresholds(body.thresholds),
      resetDemotions: body.resetDemotions === true,
      expectedUpdatedAt: expected,
    });
    return NextResponse.json({
      settings: await store.settings(ctx.userId, ctx.accountId),
    });
  } catch (err) {
    return judgeErrorResponse(err, 'settings save');
  }
}
