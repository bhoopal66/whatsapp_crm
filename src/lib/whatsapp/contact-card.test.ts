import { describe, it, expect } from 'vitest';
import {
  parseVcard,
  metaContactToShared,
  contactCardsText,
} from './contact-card';

describe('parseVcard', () => {
  it('reads the fields WhatsApp puts on a shared card', () => {
    const vcard = [
      'BEGIN:VCARD',
      'VERSION:3.0',
      'N:Al Mansoori;Ahmed;;;',
      'FN:Ahmed Al Mansoori',
      'ORG:Dargol Logistics FZE;',
      'TEL;type=CELL;type=VOICE;waid=971501234567:+971 50 123 4567',
      'TEL;type=WORK:+971 4 000 0000',
      'EMAIL;type=INTERNET:ahmed@example.ae',
      'END:VCARD',
    ].join('\r\n');
    expect(parseVcard(vcard)).toEqual({
      name: 'Ahmed Al Mansoori',
      phones: ['+971 50 123 4567', '+971 4 000 0000'],
      emails: ['ahmed@example.ae'],
      org: 'Dargol Logistics FZE',
    });
  });

  it('falls back to N, then to the first phone, for the name', () => {
    expect(
      parseVcard('BEGIN:VCARD\nN:Khan;Fatima;;;\nTEL:+971500000001\nEND:VCARD')
        ?.name
    ).toBe('Fatima Khan');
    expect(parseVcard('BEGIN:VCARD\nTEL:+971500000001\nEND:VCARD')).toEqual({
      name: '+971500000001',
      phones: ['+971500000001'],
      emails: [],
      org: null,
    });
  });

  it('unfolds continuation lines and de-duplicates numbers', () => {
    const vcard =
      'BEGIN:VCARD\nFN:Long Name That\n  Wraps\nTEL:+1 555 0100\nTEL:+1 555 0100\nEND:VCARD';
    expect(parseVcard(vcard)).toMatchObject({
      name: 'Long Name That Wraps',
      phones: ['+1 555 0100'],
    });
  });

  it('returns null for a card with neither a name nor a number', () => {
    expect(parseVcard('BEGIN:VCARD\nVERSION:3.0\nEND:VCARD')).toBeNull();
  });
});

describe('metaContactToShared', () => {
  it("maps the Cloud API's structured contact", () => {
    expect(
      metaContactToShared({
        name: { formatted_name: 'Ahmed Al Mansoori', first_name: 'Ahmed' },
        phones: [
          { phone: '+971 50 123 4567', type: 'CELL', wa_id: '971501234567' },
          { wa_id: '971400000000' },
        ],
        emails: [{ email: 'ahmed@example.ae' }],
        org: { company: 'Dargol Logistics FZE' },
      })
    ).toEqual({
      name: 'Ahmed Al Mansoori',
      phones: ['+971 50 123 4567', '+971400000000'],
      emails: ['ahmed@example.ae'],
      org: 'Dargol Logistics FZE',
    });
  });

  it('builds a name from first/last when formatted_name is absent', () => {
    expect(
      metaContactToShared({
        name: { first_name: 'Fatima', last_name: 'Khan' },
        phones: [{ phone: '+971500000001' }],
      })?.name
    ).toBe('Fatima Khan');
  });
});

describe('parseVcard: grouped properties', () => {
  // WhatsApp (an iPhone share above all) writes the number as a vCard
  // group, `item1.TEL;waid=…:…`, with its label on a sibling line.
  it('reads item1.TEL / item2.EMAIL lines', () => {
    expect(
      parseVcard(
        [
          'BEGIN:VCARD',
          'VERSION:3.0',
          'N:;Omar Khalid;;;',
          'FN:Omar Khalid',
          'item1.TEL;waid=971509876543:+971 50 987 6543',
          'item1.X-ABLabel:Mobile',
          'item2.EMAIL;type=INTERNET:omar@example.com',
          'END:VCARD',
        ].join('\n')
      )
    ).toEqual({
      name: 'Omar Khalid',
      phones: ['+971 50 987 6543'],
      emails: ['omar@example.com'],
      org: null,
    });
  });

  it('falls back to the waid when the TEL value is empty', () => {
    expect(
      parseVcard(
        'BEGIN:VCARD\nFN:Sara\nitem1.TEL;type=CELL;waid=971501112222:\nEND:VCARD'
      )?.phones
    ).toEqual(['+971501112222']);
  });
});

describe('contactCardsText', () => {
  it('lists the names for the conversation preview', () => {
    expect(
      contactCardsText([
        { name: 'A', phones: [], emails: [], org: null },
        { name: 'B', phones: [], emails: [], org: null },
      ])
    ).toBe('Contact: A, B');
    expect(
      contactCardsText([{ name: '', phones: ['+1'], emails: [], org: null }])
    ).toBe('Contact card');
  });
});

describe('a card never grows past what a screen draws', () => {
  it('keeps ten numbers and addresses of at most 200 characters', () => {
    const many = Array.from(
      { length: 50_000 },
      (_, i) => `TEL;type=CELL:+97150${String(i).padStart(7, '0')}`
    );
    const started = performance.now();
    const card = parseVcard(
      ['BEGIN:VCARD', `FN:${'n'.repeat(5000)}`, ...many, 'END:VCARD'].join('\n')
    );
    expect(performance.now() - started).toBeLessThan(1000);
    expect(card?.phones).toHaveLength(10);
    expect(card?.name).toHaveLength(200);
    const meta = metaContactToShared({
      name: { formatted_name: 'x'.repeat(5000) },
      phones: Array.from({ length: 5000 }, (_, i) => ({ phone: `+${i}` })),
      emails: Array.from({ length: 5000 }, (_, i) => ({ email: `${i}@a.b` })),
      org: { company: 'o'.repeat(5000) },
    });
    expect(meta?.phones).toHaveLength(10);
    expect(meta?.emails).toHaveLength(10);
    expect(meta?.name).toHaveLength(200);
    expect(meta?.org).toHaveLength(200);
  });
});
