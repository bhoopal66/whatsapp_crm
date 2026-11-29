import { describe, expect, it } from 'vitest';

import {
  type MentionMember,
  membersByWaId,
  mentionableMembers,
  mentionLabel,
  mentionTargetKey,
} from './mention-members';

const m = (waId: string, name: string | null = null): MentionMember => ({
  waId,
  name,
  kind: name ? 'contact' : null,
});

describe('mentionLabel', () => {
  it('uses the name, else the number with a plus', () => {
    expect(mentionLabel(m('971501234567', 'Sara'))).toBe('Sara');
    expect(mentionLabel(m('971501234567'))).toBe('+971501234567');
    expect(mentionLabel(m('971501234567', '  '))).toBe('+971501234567');
  });
});

describe('membersByWaId', () => {
  it('indexes by number', () => {
    const map = membersByWaId([m('971501234567', 'Sara'), m('447700900123')]);
    expect(map.get('971501234567')?.name).toBe('Sara');
    expect(map.size).toBe(2);
  });
});

describe('mentionableMembers', () => {
  it('drops hidden @lid members, our own number and repeats', () => {
    const list = [
      m('971501234567', 'Sara'),
      m('123456789012345@lid'),
      m('971500000001'),
      m('971501234567', 'Again'),
      m('447700900123'),
    ];
    expect(
      mentionableMembers(list, ['+971 50 000 0001']).map((x) => x.waId)
    ).toEqual(['971501234567', '447700900123']);
  });
});

it('keys a target by kind and id', () => {
  expect(mentionTargetKey({ kind: 'submission', groupId: 'g1' })).toBe(
    'submission:g1'
  );
});
