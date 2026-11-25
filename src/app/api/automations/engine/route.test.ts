import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  run: vi.fn(async () => {}),
  conversation: null as { id: string; contact_id: string } | null,
  filters: [] as unknown[][],
  restricted: false,
}))
vi.mock('@/lib/automations/engine', () => ({ runAutomationsForTrigger: h.run }))
vi.mock('@/lib/auth/account', async () => {
  class ForbiddenError extends Error {}
  return {
    requireRole: async () => ({
      accountId: 'acc-1',
      salesRestricted: h.restricted,
      supabase: {
        from: () => {
          const q: Record<string, unknown> = {}
          const add = (...args: unknown[]) => {
            h.filters.push(args)
            return q
          }
          Object.assign(q, {
            select: () => q,
            eq: add,
            is: add,
            maybeSingle: async () => ({ data: h.conversation, error: null }),
          })
          return q
        },
      },
    }),
    assertSalesAccess: (ctx: { salesRestricted: boolean }) => {
      if (ctx.salesRestricted) throw new ForbiddenError('no')
      return ctx
    },
    toErrorResponse: () => new Response('{}', { status: 403 }),
  }
})

import { POST } from './route'

const CHAT = '00000000-0000-4000-8000-000000000001'
const CONTACT = '00000000-0000-4000-8000-000000000002'
const post = (body: unknown) =>
  POST(new Request('https://x.test/', { method: 'POST', body: JSON.stringify(body) }))
const context = () => (h.run.mock.calls[0] as unknown as [{ context: Record<string, unknown> }])[0].context

beforeEach(() => {
  h.run.mockClear()
  h.filters = []
  h.conversation = null
  h.restricted = false
})

describe('POST /api/automations/engine', () => {
  it('passes plain texts on, and nothing the engine sets itself', async () => {
    const res = await post({
      trigger_type: 'keyword_match',
      contact_id: CONTACT,
      context: {
        message_text: 'hi',
        sales_answers_off: 'x',
        vars: { name: 'A', _chat_tag_chain_depth: -9, big: 'y'.repeat(10_000), o: { a: 1 } },
        agent_id: 'not-an-id',
      },
    })
    expect(res.status).toBe(200)
    const c = context()
    expect(c.message_text).toBe('hi')
    expect(c.sales_answers_off).toBeUndefined()
    expect(c.agent_id).toBeUndefined()
    expect(Object.keys(c.vars as object)).toEqual(['name', 'big'])
    expect(((c.vars as { big: string }).big ?? '').length).toBe(4096)
  })

  it('reads only a company chat of this workspace, of that contact', async () => {
    const body = {
      trigger_type: 'intent_match',
      contact_id: CONTACT,
      context: { conversation_id: CHAT, message_text: 'x', message_id: 'm' },
    }
    expect((await post(body)).status).toBe(404)
    h.conversation = { id: CHAT, contact_id: '00000000-0000-4000-8000-000000000009' }
    expect((await post(body)).status).toBe(404)
    expect(h.run).not.toHaveBeenCalled()
    h.conversation = { id: CHAT, contact_id: CONTACT }
    expect((await post(body)).status).toBe(200)
    expect(h.filters).toContainEqual(['account_id', 'acc-1'])
    expect(h.filters).toContainEqual(['personal_owner_id', null])
  })

  it('refuses a department without sales, and a contact that is no id', async () => {
    h.restricted = true
    expect((await post({ trigger_type: 'x' })).status).toBe(403)
    h.restricted = false
    expect((await post({ trigger_type: 'x', contact_id: 'a,b' })).status).toBe(400)
    expect(h.run).not.toHaveBeenCalled()
  })
})
