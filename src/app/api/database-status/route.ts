/**
 * GET /api/database-status (admin+): which migration files the database
 * is missing (src/lib/db-schema/check.ts). Backs Settings -> Database.
 * Read only. `?fresh=1` asks the database again instead of the answer
 * kept for five minutes.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { requireRole, toErrorResponse } from '@/lib/auth/account';
import { supabaseAdmin } from '@/lib/automations/admin-client';
import { cachedSchemaStatus } from '@/lib/db-schema/check';

export const dynamic = 'force-dynamic';

export async function GET(request: NextRequest) {
  try {
    await requireRole('admin');
    const fresh = request.nextUrl.searchParams.get('fresh') === '1';
    const status = await cachedSchemaStatus(supabaseAdmin(), { fresh });
    return NextResponse.json(status, {
      headers: { 'Cache-Control': 'no-store' },
    });
  } catch (err) {
    return toErrorResponse(err);
  }
}
