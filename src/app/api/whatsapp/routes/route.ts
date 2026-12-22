import { NextResponse } from 'next/server';

import { missingColumn } from '@/lib/ai/config';
import { requireRole, toErrorResponse } from '@/lib/auth/account';
import {
  ROUTING_SURFACES,
  isRoutingSurface,
  loadChannels,
  primaryChannel,
  ChannelError,
  type RoutingSurface,
} from '@/lib/whatsapp/channels';
import { loadNumberLoads } from '@/lib/whatsapp/number-load';
import {
  PERSONAL_NUMBER_HINT,
  personalNumberRefusal,
} from '@/lib/whatsapp/personal-numbers';
import { isShared } from '@/lib/whatsapp/spread';
import { isNumberDown } from '@/lib/whatsapp/stand-in';

/**
 * The admin-level routing selector: which connected number sends what.
 *
 * An account can hold a Whapi channel (conversational — free-form
 * replies, no 24-hour window) and a Meta Cloud API number (marketing —
 * approved templates on the official business platform) at the same
 * time. This endpoint backs the Settings → WhatsApp screen where an
 * admin points each surface at one of them.
 *
 * A surface with no row falls back to the account's primary channel. While
 * the phones share new work (`accounts.share_new_chats`, 466) and the
 * primary is one of them, the connected phones do it in turn (spread.ts),
 * the AI's replies aside.
 *
 * Note that two surfaces are advisory rather than absolute: `inbox` and
 * `api` reply on whichever number the customer last wrote to, and fall
 * back to their configured route only for a thread with no inbound
 * history. Replying to someone from a number they never contacted is
 * both confusing and, on Meta, outside the service window. The bot
 * surfaces (`broadcast`, `automation`, `flow`, `ai_reply`) always obey
 * the route — that is the point of routing marketing to Meta.
 */

/** Human-readable purpose per surface, shown next to each selector. */
const SURFACE_DESCRIPTIONS: Record<RoutingSurface, string> = {
  inbox: 'Replies an agent types in the shared inbox',
  broadcast: 'Campaigns sent to many contacts at once',
  automation: 'Keyword, tag, and scheduled automation steps',
  flow: 'Conversational flow nodes',
  ai_reply: 'AI auto-reply drafts sent to the customer',
  api: 'Messages sent through the public /api/v1 endpoints',
};

/** Surfaces that follow the customer's channel before consulting a route. */
const FOLLOWS_CONVERSATION: RoutingSurface[] = ['inbox', 'api'];

export async function GET() {
  try {
    const { supabase, accountId } = await requireRole('admin');

    const channels = await loadChannels(supabase, accountId);
    const fallback = primaryChannel(channels);

    const [{ data: routes, error }, { data: ai }] = await Promise.all([
      supabase
        .from('whatsapp_routes')
        .select('surface, config_id')
        .eq('account_id', accountId),
      supabase
        .from('ai_configs')
        .select('reply_on_all_numbers')
        .eq('account_id', accountId),
    ]);

    if (error) {
      console.error('[whatsapp/routes] load failed:', error);
      return NextResponse.json(
        { error: 'Failed to load routing' },
        { status: 500 }
      );
    }

    const bySurface = new Map(
      (routes ?? []).map((r) => [r.surface as string, r.config_id as string])
    );
    const loads = await loadNumberLoads(supabase, accountId);

    return NextResponse.json({
      /** The phones that share the work without a route; null: they do not. */
      shared: isShared(fallback?.id, loads)
        ? channels.filter((c) => loads.has(c.id)).map((c) => c.id)
        : null,
      /**
       * The numbers the AI answers on (467), known HR lines left out: it says
       * nothing in HR's chats. Null: only on its own one.
       */
      ai_numbers: ai?.[0]?.reply_on_all_numbers
        ? channels
            .filter(
              (c) =>
                !c.isPersonal &&
                (!loads || c.provider === 'meta' || loads.has(c.id))
            )
            .map((c) => c.id)
        : null,
      // Credentials are stripped — this is the browser-facing shape.
      channels: channels.map((c) => ({
        id: c.id,
        provider: c.provider,
        label: c.label,
        phone_number_id: c.phoneNumberId,
        waba_id: c.wabaId,
        is_primary: c.isPrimary,
        is_personal: c.isPersonal,
        status: c.status,
      })),
      routes: ROUTING_SURFACES.map((surface) => {
        const explicit = bySurface.get(surface) ?? null;
        return {
          surface,
          description: SURFACE_DESCRIPTIONS[surface],
          /** null means "inherit the primary channel". */
          config_id: explicit,
          /** What will actually be used right now. */
          effective_config_id: explicit ?? fallback?.id ?? null,
          follows_conversation: FOLLOWS_CONVERSATION.includes(surface),
        };
      }),
    });
  } catch (error) {
    if (error instanceof ChannelError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status }
      );
    }
    return toErrorResponse(error);
  }
}

/**
 * Set (or clear) the channel for one or more surfaces.
 *
 * Body: `{ routes: { [surface]: config_id | null } }`, where null means
 * "inherit the primary". Partial updates are fine — surfaces the body
 * does not mention are left alone.
 *
 * `share_new_chats: true` has the phones share what would be the primary's
 * work. That takes a phone as the primary: with the official number there,
 * the oldest connected phone takes its place.
 */
export async function PUT(request: Request) {
  try {
    const { supabase, accountId } = await requireRole('admin');

    const body = (await request.json()) as {
      routes?: Record<string, string | null>;
      /** Optionally move the account fallback to another channel. */
      primary_config_id?: string;
      share_new_chats?: unknown;
    };
    const requested = body.routes ?? {};
    if (typeof requested !== 'object') {
      return NextResponse.json(
        {
          error: 'Body must be { routes: { <surface>: <channel id or null> } }',
        },
        { status: 400 }
      );
    }

    const share = body.share_new_chats;
    if (share !== undefined && typeof share !== 'boolean') {
      return NextResponse.json(
        { error: 'share_new_chats must be true or false' },
        { status: 400 }
      );
    }

    const channels = await loadChannels(supabase, accountId);
    const validIds = new Set(channels.map((c) => c.id));
    const personalIds = new Set(
      channels.filter((c) => c.isPersonal).map((c) => c.id)
    );

    // Validate everything before writing anything, so a typo in one
    // surface cannot leave the routing half-applied.
    if (body.primary_config_id !== undefined) {
      if (!validIds.has(body.primary_config_id)) {
        return NextResponse.json(
          {
            error: `No connected WhatsApp channel with id "${body.primary_config_id}".`,
          },
          { status: 400 }
        );
      }
    }

    const toSet: Array<{ surface: RoutingSurface; configId: string }> = [];
    const toClear: RoutingSurface[] = [];

    for (const [surface, configId] of Object.entries(requested)) {
      if (!isRoutingSurface(surface)) {
        return NextResponse.json(
          { error: `Unknown surface "${surface}".` },
          { status: 400 }
        );
      }
      if (configId === null) {
        toClear.push(surface);
        continue;
      }
      if (typeof configId !== 'string' || !validIds.has(configId)) {
        return NextResponse.json(
          { error: `No connected WhatsApp channel with id "${configId}".` },
          { status: 400 }
        );
      }
      toSet.push({ surface, configId });
    }

    // Migration 190 refuses these in the database too, but only once the
    // writes have started.
    if (
      (body.primary_config_id !== undefined &&
        personalIds.has(body.primary_config_id)) ||
      toSet.some((r) => personalIds.has(r.configId))
    ) {
      return personalNumberRefusal({ hint: PERSONAL_NUMBER_HINT })!;
    }

    // The writes are separate statements, so the ones the database may
    // still refuse (190) go first: the routes, then the default, and the
    // clears last. A failure after a write that landed says what was
    // saved (saving again is harmless).
    const saved: string[] = [];
    const failed = (error: { hint?: string | null }) => {
      const refusal = personalNumberRefusal(error);
      if (saved.length === 0) {
        return (
          refusal ??
          NextResponse.json(
            { error: 'Failed to update routing' },
            { status: 500 }
          )
        );
      }
      return NextResponse.json(
        {
          error: `Only a part was saved: ${saved.join(' and ')}. The rest was not. Reload to see what is set now, then save again.`,
          saved,
        },
        { status: refusal ? 409 : 500 }
      );
    };

    if (toSet.length > 0) {
      // UNIQUE(account_id, surface) makes this an idempotent upsert —
      // re-pointing a surface replaces its row rather than adding one.
      const { error } = await supabase.from('whatsapp_routes').upsert(
        toSet.map(({ surface, configId }) => ({
          account_id: accountId,
          surface,
          config_id: configId,
          updated_at: new Date().toISOString(),
        })),
        { onConflict: 'account_id,surface' }
      );
      if (error) {
        console.error('[whatsapp/routes] upsert failed:', error);
        return failed(error);
      }
      saved.push('the chosen numbers');
    }

    let primaryId = body.primary_config_id;
    if (share !== undefined) {
      const { error } = await supabase
        .from('accounts')
        .update({ share_new_chats: share })
        .eq('id', accountId);
      // Without 466 nothing is shared: off is what it is already.
      const offAlready = !share && missingColumn(error, ['share_new_chats']);
      if (error && !offAlready) {
        console.error('[whatsapp/routes] sharing not saved:', error);
        return failed(error);
      }
      if (!error) saved.push('whether the phones share new chats');
      if (share && primaryId === undefined) {
        // Read after the write: it lists nobody while sharing is off.
        const loads = await loadNumberLoads(supabase, accountId);
        const phones = channels.filter((c) => loads?.has(c.id));
        if (!phones.some((c) => c.id === primaryChannel(channels)?.id)) {
          primaryId = (phones.find((c) => !isNumberDown(c)) ?? phones[0])?.id;
        }
      }
    }

    if (primaryId !== undefined) {
      // One transaction (migration 062): demote then promote, so the
      // one-primary index is never tripped and the account is never
      // left without a default if the second write fails.
      const { error: primaryError } = await supabase.rpc(
        'set_primary_channel',
        { p_config_id: primaryId }
      );
      if (primaryError) {
        console.error('[whatsapp/routes] set primary failed:', primaryError);
        return failed(primaryError);
      }
      saved.push('the default number');
    }

    if (toClear.length > 0) {
      const { error } = await supabase
        .from('whatsapp_routes')
        .delete()
        .eq('account_id', accountId)
        .in('surface', toClear);
      if (error) {
        console.error('[whatsapp/routes] clear failed:', error);
        return failed(error);
      }
    }

    return NextResponse.json({
      success: true,
      updated: toSet.length + toClear.length,
    });
  } catch (error) {
    if (error instanceof ChannelError) {
      return NextResponse.json(
        { error: error.message },
        { status: error.status }
      );
    }
    return toErrorResponse(error);
  }
}
