import { describe, expect, it } from 'vitest';

import { listTemplates, type TemplateRow } from './templates';

const row = (over: Partial<TemplateRow>): TemplateRow =>
  ({
    id: over.name ?? 'x',
    user_id: 'u',
    name: 'x',
    category: 'Marketing',
    language: 'en_US',
    body_text: 'Hello',
    status: 'APPROVED',
    meta_template_id: 'm1',
    created_at: '2026-11-01T00:00:00Z',
    updated_at: '2026-11-02T00:00:00Z',
    ...over,
  }) as TemplateRow;

describe('listTemplates', () => {
  const rows = [
    row({ name: 'follow_up', body_text: 'Hi {{1}}, did the {{2}} arrive?' }),
    row({ name: 'named', body_text: 'Hi {{customer_name}} from {{bank}}' }),
    row({ name: 'in_review', status: 'PENDING' }),
    row({ name: 'paused', status: 'PAUSED' }),
    row({ name: 'draft', status: 'DRAFT' }),
    row({ name: 'gone', status: 'DISABLED' }),
    // Saved, then refused by Meta on submission.
    row({
      name: 'refused',
      meta_template_id: undefined,
      submission_error: 'bad',
    }),
    // Two teammates saved the same one: Meta's approved row wins.
    row({ id: 'local', name: 'dup', meta_template_id: undefined }),
    row({ id: 'meta', name: 'dup' }),
  ];

  it('lists sendable ones only by default, one row per name and language', () => {
    const out = listTemplates(rows, true);
    expect(out.map((t) => t.name)).toEqual(['dup', 'follow_up', 'named']);
    expect(out.find((t) => t.name === 'dup')!.id).toBe('meta');
    expect(out.every((t) => t.sendable && t.blocked === null)).toBe(true);
  });

  it('names the variables in the order template.params fills them (named ones sorted, as a send reads them)', () => {
    const out = listTemplates(rows, true);
    expect(out.find((t) => t.name === 'follow_up')!.variables).toEqual([
      '1',
      '2',
    ]);
    expect(out.find((t) => t.name === 'named')!.variables).toEqual([
      'bank',
      'customer_name',
    ]);
  });

  it('with all, adds the blocked ones last with the reason, never drafts or gone ones', () => {
    const out = listTemplates(rows, false);
    expect(out.slice(-3).map((t) => [t.name, t.blocked])).toEqual([
      ['in_review', 'waiting'],
      ['paused', 'paused'],
      ['refused', 'not_approved'],
    ]);
    expect(out.map((t) => t.name)).not.toContain('draft');
    expect(out.map((t) => t.name)).not.toContain('gone');
  });

  it('shows header text only for a text header, and keeps well-formed buttons', () => {
    const [t] = listTemplates(
      [
        row({
          name: 'h',
          header_type: 'image',
          header_content: 'internal-handle',
          buttons: [
            { type: 'QUICK_REPLY', text: 'Yes' },
            { nope: true },
          ] as unknown as TemplateRow['buttons'],
        }),
      ],
      true
    );
    expect(t.header).toEqual({ type: 'image', text: null });
    expect(t.buttons).toEqual([{ type: 'QUICK_REPLY', text: 'Yes' }]);
  });
});
