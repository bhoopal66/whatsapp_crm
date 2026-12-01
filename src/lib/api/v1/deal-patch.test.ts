import { describe, expect, it } from 'vitest';

import { dealUpdateRow, parseDealPatch } from './deal-patch';

const STAGE = '11111111-1111-4111-8111-111111111111';
const PIPE = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';

describe('parseDealPatch', () => {
  it('keeps only the fields given, tidied', () => {
    expect(
      parseDealPatch({
        stage_id: STAGE,
        value: 12500.505,
        expected_close_date: '2026-12-31',
        notes: '  waiting for the audited accounts ',
      })
    ).toEqual({
      ok: true,
      patch: {
        stage_id: STAGE,
        value: 12500.51,
        expected_close_date: '2026-12-31',
        notes: 'waiting for the audited accounts',
      },
    });
    expect(parseDealPatch({ owner: null, notes: '' })).toEqual({
      ok: true,
      patch: { owner: null, notes: null },
    });
  });

  it.each([
    [{}, /Nothing to change/],
    [{ if_updated_at: '2026-11-30T10:00:00Z' }, /Nothing to change/],
    [{ stage: STAGE }, /Unknown field 'stage'/],
    [{ status: 'closed' }, /status/],
    [{ pipeline_id: PIPE }, /stage_id/],
    [{ stage_id: 'Documents' }, /uuid/],
    [{ value: -1 }, /value/],
    [{ value: 10_000_000_000 }, /value/],
    [{ value: '100' }, /value/],
    [{ currency: 'aed' }, /currency/],
    [{ expected_close_date: '2026-02-30' }, /expected_close_date/],
    [{ expected_close_date: '31/12/2026' }, /expected_close_date/],
    [{ title: '  ' }, /title/],
    [{ owner: 'Sara' }, /owner/],
    [{ notes: 'n'.repeat(5001) }, /notes/],
    [{ title: 'x', if_updated_at: 'yesterday' }, /if_updated_at/],
    [[], /JSON object/],
  ])('refuses %j', (body, message) => {
    const r = parseDealPatch(body);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.message).toMatch(message);
  });
});

describe('dealUpdateRow', () => {
  it('writes the owner as the profile the deal stores, and nothing else unasked', () => {
    expect(
      dealUpdateRow(
        { status: 'won', owner: USER, if_updated_at: 'x' },
        'prof-1'
      )
    ).toEqual({ status: 'won', assigned_to: 'prof-1' });
    expect(dealUpdateRow({ owner: null }, null)).toEqual({ assigned_to: null });
    expect(dealUpdateRow({ title: 'T' }, undefined)).toEqual({ title: 'T' });
  });
});
