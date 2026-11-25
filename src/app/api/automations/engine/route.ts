import { NextResponse } from 'next/server'
import { assertSalesAccess, requireRole, toErrorResponse } from '@/lib/auth/account'
import { runAutomationsForTrigger, type AutomationContext } from '@/lib/automations/engine'
import { checkRateLimit, rateLimitResponse, RATE_LIMITS } from '@/lib/rate-limit'
import type { AutomationTriggerType } from '@/types'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_VARS = 50

/**
 * What a caller may say about the event: plain texts and the ids of this
 * workspace. The engine's own marks (`_…` variables, sales_answers_off)
 * are never a caller's, and another workspace's chat is not read for one.
 */
function callerContext(raw: unknown): AutomationContext {
  const from = (raw ?? {}) as Record<string, unknown>
  const text = (v: unknown, max: number) =>
    typeof v === 'string' ? v.slice(0, max) : undefined
  const vars: Record<string, unknown> = {}
  if (from.vars && typeof from.vars === 'object' && !Array.isArray(from.vars)) {
    for (const [k, v] of Object.entries(from.vars).slice(0, MAX_VARS)) {
      if (k.startsWith('_') || k.length > 60) continue
      if (typeof v === 'number' || typeof v === 'boolean') vars[k] = v
      else if (typeof v === 'string') vars[k] = v.slice(0, 4096)
    }
  }
  const id = (v: unknown) => (typeof v === 'string' && UUID.test(v) ? v : undefined)
  return {
    message_text: text(from.message_text, 8000),
    message_id: text(from.message_id, 200),
    interactive_reply_id: text(from.interactive_reply_id, 256),
    conversation_id: id(from.conversation_id),
    agent_id: id(from.agent_id),
    chat_tag_id: id(from.chat_tag_id),
    chat_sub_tag_id: id(from.chat_sub_tag_id),
    previous_chat_tag_id: id(from.previous_chat_tag_id),
    previous_chat_sub_tag_id: id(from.previous_chat_sub_tag_id),
    vars,
  }
}

/**
 * Manual trigger for testing or for external integrations that want
 * to fire automations. Auth is required — we resolve the caller's
 * account_id and dispatch over the account's automations.
 */
export async function POST(request: Request) {
  // Firing automations sends outbound WhatsApp: admins only.
  let accountId: string
  let context: AutomationContext
  let contactId: string | null
  let triggerType: string
  try {
    const ctx = assertSalesAccess(await requireRole('admin'))
    accountId = ctx.accountId

    const limit = checkRateLimit(`automations:engine:${accountId}`, RATE_LIMITS.automationEngine)
    if (!limit.success) return rateLimitResponse(limit)

    const body = await request.json().catch(() => null)
    if (typeof body?.trigger_type !== 'string') {
      return NextResponse.json({ error: 'trigger_type required' }, { status: 400 })
    }
    if (body.contact_id != null && !(typeof body.contact_id === 'string' && UUID.test(body.contact_id))) {
      return NextResponse.json({ error: 'contact_id must be an id' }, { status: 400 })
    }
    triggerType = body.trigger_type
    contactId = body.contact_id ?? null
    context = callerContext(body.context)
    if (context.conversation_id) {
      // Their own workspace's company chat, as they see it themselves.
      const { data } = await ctx.supabase
        .from('conversations')
        .select('id, contact_id')
        .eq('id', context.conversation_id)
        .eq('account_id', accountId)
        .is('personal_owner_id', null)
        .maybeSingle()
      if (!data || (contactId && data.contact_id !== contactId)) {
        return NextResponse.json({ error: 'Conversation not found' }, { status: 404 })
      }
    }
  } catch (err) {
    return toErrorResponse(err)
  }

  await runAutomationsForTrigger({
    accountId,
    triggerType: triggerType as AutomationTriggerType,
    contactId,
    context,
  })

  return NextResponse.json({ ok: true })
}
