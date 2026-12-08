import { describe, expect, it } from 'vitest';
import type { AudienceConfig } from '@/hooks/use-broadcast-sending';
import {
  DRAFT_CSV_MAX_ROWS,
  deserializeDraft,
  draftResumeStep,
  embeddedDraftVersion,
  findDraftTemplate,
  reopenedSchedule,
  reopenedScheduledAt,
  serializeDraft,
  type DraftInput,
} from './draft-state';
import { normalizeSkipActiveDays } from './active-skip';

const base = (audience: AudienceConfig): DraftInput => ({
  template: { name: 'promo', language: 'en' },
  audience,
  variables: { '1': { source: 'contact_field', field: 'name' } as never },
  headerMediaUrl: 'https://x/y.png',
  name: 'Spring',
  scheduledAt: new Date('2030-01-01T10:00:00Z'),
  quietHours: { start: '21:00', end: '08:00', tz: 'Asia/Dubai' },
  followUpFlowId: 'flow-1',
  replyAssigneeId: 'user-7',
});

describe('draft round trip', () => {
  it('keeps the whole wizard through JSON', () => {
    const audience: AudienceConfig = {
      type: 'chat_tags',
      chatTagIds: ['a', 'b'],
      chatTagMatch: 'all',
      excludeChatTagIds: ['x'],
      skipRecentDays: 7,
      bankCodes: ['ADCB'],
      bankSource: 'chat_tag',
      leadSources: ['ad', 'web_form'],
    };
    const stored = JSON.parse(JSON.stringify(serializeDraft(base(audience))));
    const back = deserializeDraft(stored)!;
    expect(back.template).toEqual({ name: 'promo', language: 'en' });
    expect(back.audience).toMatchObject(audience);
    expect(back.name).toBe('Spring');
    expect(back.scheduledAt).toBe('2030-01-01T10:00:00.000Z');
    expect(back.quietHours?.tz).toBe('Asia/Dubai');
    expect(back.followUpFlowId).toBe('flow-1');
    expect(back.headerMediaUrl).toBe('https://x/y.png');
    expect(back.csvDropped).toBe(false);
  });

  it('keeps custom-field and compass selections, drops the compass sample', () => {
    const audience: AudienceConfig = {
      type: 'compass',
      compass: { offset: 10, limit: 50, order: 'newest' } as never,
      compassSample: { phone: '1' } as never,
      compassSampleRows: [{ phone: '1' } as never],
      compassSampleKey: 'k',
    };
    const back = deserializeDraft(
      JSON.parse(JSON.stringify(serializeDraft(base(audience))))
    )!;
    expect(back.audience.compass).toEqual(audience.compass);
    expect(back.audience.compassSample).toBeUndefined();
    expect(back.audience.compassSampleRows).toBeUndefined();
  });

  it('stores a small CSV and flags a big one as dropped', () => {
    const rows = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ phone: `97150${i}` }));
    const small = serializeDraft(
      base({ type: 'csv', csvContacts: rows(10) as never })
    );
    expect(small.audience.csvContacts).toHaveLength(10);
    expect(small.csvDropped).toBe(false);
    const big = serializeDraft(
      base({ type: 'csv', csvContacts: rows(DRAFT_CSV_MAX_ROWS + 1) as never })
    );
    expect(big.audience.csvContacts).toBeUndefined();
    expect(big.csvDropped).toBe(true);
  });
});

describe('deserializeDraft', () => {
  it('rejects non-drafts and tolerates old/partial shapes', () => {
    expect(deserializeDraft(null)).toBeNull();
    expect(deserializeDraft({ v: 2 })).toBeNull();
    const d = deserializeDraft({ v: 1, audience: { type: 'bogus' } })!;
    expect(d.audience.type).toBe('all');
    expect(d.audience.chatTagMatch).toBe('any');
    expect(d.template).toBeNull();
    expect(d.variables).toEqual({});
  });
});

describe('reply assignee in a draft', () => {
  it('keeps the chosen person through JSON', () => {
    const back = deserializeDraft(
      JSON.parse(JSON.stringify(serializeDraft(base({ type: 'all' }))))
    )!;
    expect(back.replyAssigneeId).toBe('user-7');
  });

  it('reads an older draft without the field as nobody', () => {
    const { replyAssigneeId: _r, ...old } = serializeDraft(
      base({ type: 'all' })
    );
    void _r;
    const back = deserializeDraft(JSON.parse(JSON.stringify(old)))!;
    expect(back.replyAssigneeId).toBeNull();
    expect(back.followUpFlowId).toBe('flow-1');
  });

  it('reads a non-string as nobody', () => {
    for (const bad of [42, true, { id: 'user-7' }, ['user-7'], null]) {
      const stored = {
        ...JSON.parse(JSON.stringify(serializeDraft(base({ type: 'all' })))),
        replyAssigneeId: bad,
      };
      expect(deserializeDraft(stored)!.replyAssigneeId).toBeNull();
    }
  });
});

describe('draftResumeStep', () => {
  it('lands on the furthest step whose input exists', () => {
    const a: AudienceConfig = { type: 'all' };
    expect(draftResumeStep({ audience: a, name: '' }, false)).toBe(0);
    expect(
      draftResumeStep({ audience: { type: 'chat_tags' }, name: 'x' }, true)
    ).toBe(1);
    expect(draftResumeStep({ audience: a, name: ' ' }, true)).toBe(2);
    expect(draftResumeStep({ audience: a, name: 'x' }, true)).toBe(3);
  });
});

describe('reopenedScheduledAt', () => {
  it('drops a time that has passed', () => {
    const now = new Date('2030-06-01T00:00:00Z');
    expect(reopenedScheduledAt('2030-01-01T00:00:00Z', now)).toBeNull();
    expect(reopenedScheduledAt('2031-01-01T00:00:00Z', now)).toEqual(
      new Date('2031-01-01T00:00:00Z')
    );
    expect(reopenedScheduledAt(null, now)).toBeNull();
  });
});

describe('embeddedDraftVersion', () => {
  it('reads the version from an object embed', () => {
    expect(embeddedDraftVersion({ v: 1 })).toBe(1);
  });
  it('reads the version from a one-element array embed', () => {
    expect(embeddedDraftVersion([{ v: 1 }])).toBe(1);
  });
  it('is null with no draft row (RLS hides it below admin)', () => {
    expect(embeddedDraftVersion(null)).toBeNull();
    expect(embeddedDraftVersion(undefined)).toBeNull();
    expect(embeddedDraftVersion([])).toBeNull();
  });
  it('is null when the state carries no numeric version', () => {
    expect(embeddedDraftVersion({ v: null })).toBeNull();
    expect(embeddedDraftVersion([{ v: '1' }])).toBeNull();
    expect(embeddedDraftVersion({})).toBeNull();
  });
});

describe('reopenedSchedule', () => {
  const now = new Date('2026-11-23T08:00:00Z');

  it('names a past schedule as dropped, so the page can say so', () => {
    expect(reopenedSchedule('2026-11-22T08:00:00.000Z', now)).toEqual({
      at: null,
      dropped: new Date('2026-11-22T08:00:00.000Z'),
    });
  });

  it('drops nothing for a future or missing schedule', () => {
    expect(reopenedSchedule('2026-11-24T08:00:00.000Z', now)).toEqual({
      at: new Date('2026-11-24T08:00:00.000Z'),
      dropped: null,
    });
    expect(reopenedSchedule(null, now)).toEqual({ at: null, dropped: null });
  });
});

describe('findDraftTemplate', () => {
  function fakeClient(rows: Record<string, unknown>[]) {
    let out = [...rows];
    const orders: string[] = [];
    const q = {
      select: () => q,
      eq: (col: string, v: unknown) => {
        out = out.filter((r) => r[col] === v);
        return q;
      },
      order: (col: string) => {
        orders.push(col);
        return q;
      },
      limit: async (n: number) => ({ data: out.slice(0, n), error: null }),
    };
    return { client: { from: () => q } as never, orders };
  }
  const ref = { name: 'promo', language: 'en' };

  it('skips a template that is no longer approved', async () => {
    const { client } = fakeClient([
      { id: '1', ...ref, status: 'PAUSED' },
      { id: '2', ...ref, status: 'REJECTED' },
    ]);
    expect(await findDraftTemplate(client, ref)).toBeNull();
  });

  it('returns the approved one, in a fixed order', async () => {
    const { client, orders } = fakeClient([
      { id: '1', ...ref, status: 'PAUSED' },
      { id: '2', ...ref, status: 'APPROVED' },
    ]);
    expect(await findDraftTemplate(client, ref)).toMatchObject({ id: '2' });
    expect(orders).toEqual(['created_at', 'id']);
  });
});

describe('draft round trip: skip an active chat or an open application', () => {
  const roundTrip = (audience: AudienceConfig) =>
    deserializeDraft(
      JSON.parse(JSON.stringify(serializeDraft(base(audience))))
    )!.audience;

  it('a draft saved with the box unticked reopens unticked', () => {
    const back = roundTrip({ type: 'all', skipActiveDays: 0 });
    expect(back.skipActiveDays).toBe(0);
    expect(normalizeSkipActiveDays(back.skipActiveDays)).toBe(0);
  });

  it('a draft keeps the period chosen, on the list or off it', () => {
    expect(roundTrip({ type: 'all', skipActiveDays: 180 }).skipActiveDays).toBe(
      180
    );
    expect(roundTrip({ type: 'all', skipActiveDays: 45 }).skipActiveDays).toBe(
      45
    );
  });

  it('a draft from before the box reopens ticked at the default', () => {
    const back = deserializeDraft({
      v: 1,
      audience: { type: 'all', skipRecentDays: 7 },
    })!.audience;
    expect(normalizeSkipActiveDays(back.skipActiveDays)).toBe(90);
  });
});
