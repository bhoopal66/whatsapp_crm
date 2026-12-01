import { describe, expect, it } from 'vitest';

import {
  fileSizeLabel,
  groupContactCards,
  groupDownloadUrl,
  groupMediaView,
  safeMediaUrl,
} from './group-media';

const LINK = 'https://s3.eu-central-1.wasabisys.com/in-files/1234/doc.pdf';

describe('groupMediaView', () => {
  it('turns a document into a card view with its name, size and link', () => {
    const v = groupMediaView(
      'document',
      {
        id: 'abc',
        link: LINK,
        mime_type: 'application/pdf',
        filename: 'Salary certificate.pdf',
        file_size: 245_760,
      },
      'Salary certificate.pdf'
    );
    expect(v).toEqual({
      kind: 'document',
      url: LINK,
      filename: 'Salary certificate.pdf',
      sizeLabel: '240 KB',
      // The body only repeated the file name: no caption under the card.
      caption: null,
      location: null,
    });
  });

  it('keeps a real caption', () => {
    const v = groupMediaView(
      'image',
      { link: LINK, filename: null },
      'My Emirates ID'
    );
    expect(v?.kind).toBe('image');
    expect(v?.caption).toBe('My Emirates ID');
  });

  it('has no url when the gateway gave no https link', () => {
    expect(
      groupMediaView('document', { filename: 'a.pdf' }, null)?.url
    ).toBeNull();
    expect(
      groupMediaView('document', { link: 'javascript:alert(1)' }, null)?.url
    ).toBeNull();
    expect(
      groupMediaView('document', { link: 'http://x.example/a.pdf' }, null)?.url
    ).toBeNull();
  });

  it('draws a location as a map link', () => {
    const v = groupMediaView(
      'location',
      { location: { latitude: 25.2, longitude: 55.27, name: 'Office' } },
      null
    );
    expect(v?.location).toEqual({
      label: 'Office',
      mapUrl: 'https://www.google.com/maps/search/?api=1&query=25.2,55.27',
    });
  });

  it('is null for text and for anything it does not draw', () => {
    expect(groupMediaView('text', null, 'Hello')).toBeNull();
    expect(groupMediaView('unsupported', { link: LINK }, null)).toBeNull();
    expect(groupMediaView(null, { link: LINK }, null)).toBeNull();
    expect(groupMediaView('location', { location: {} }, null)).toBeNull();
  });
});

describe('helpers', () => {
  it('labels sizes', () => {
    expect(fileSizeLabel(500)).toBe('500 B');
    expect(fileSizeLabel(2048)).toBe('2 KB');
    expect(fileSizeLabel(3 * 1024 * 1024)).toBe('3.0 MB');
    expect(fileSizeLabel(null)).toBeNull();
    expect(fileSizeLabel(0)).toBeNull();
  });

  it('accepts only https urls', () => {
    expect(safeMediaUrl(LINK)).toBe(LINK);
    expect(safeMediaUrl('  ')).toBeNull();
    expect(safeMediaUrl('data:text/html,hi')).toBeNull();
  });

  // 382: a route that read an ENDED group's archive hands out the app link
  // with a pass; it is drawn and downloaded as it is.
  it("accepts our own media route's link to one of our objects", () => {
    const granted =
      '/api/media/chat-media/account-0a1b2c3d-0000-4000-8000-000000000001/inbound/1-a.jpg?g=1.abc';
    expect(safeMediaUrl(granted)).toBe(granted);
    expect(groupMediaView('image', { link: granted }, null)?.url).toBe(granted);
    expect(groupDownloadUrl(granted, 'a.jpg')).toBe(
      `${granted}&download=a.jpg`
    );
    for (const bad of [
      '/api/media/chat-media/not-an-account/x.jpg',
      // Only chat-media: a flow-media app link is not a group file.
      '/api/media/flow-media/account-0a1b2c3d-0000-4000-8000-000000000001/x.jpg',
      '/api/media/chat-media/account-0a1b2c3d-0000-4000-8000-000000000001',
      '/api/media/../../evil',
      '/api/mediax/chat-media/x',
      '//evil.example/api/media/chat-media/x',
      '/other/route',
    ]) {
      expect(safeMediaUrl(bad)).toBeNull();
    }
  });
});

describe('groupContactCards', () => {
  const card = {
    name: 'Omar Khalid',
    phones: ['+971 50 987 6543'],
    emails: ['omar@example.com'],
    org: 'Acme',
  };

  it('reads the stored card(s)', () => {
    expect(
      groupContactCards(
        'contacts',
        { contacts: [card] },
        'Contact: Omar Khalid'
      )
    ).toEqual([card]);
  });

  it('is null for any other message type', () => {
    expect(groupContactCards('text', { contacts: [card] }, 'hi')).toBeNull();
    expect(groupContactCards('document', null, 'x.pdf')).toBeNull();
  });

  it('turns an older text-only card into a name-only card', () => {
    expect(groupContactCards('contacts', null, 'Contact: Omar Khalid')).toEqual(
      [{ name: 'Omar Khalid', phones: [], emails: [], org: null }]
    );
    expect(groupContactCards('contacts', null, 'Contact card')).toEqual([
      { name: '', phones: [], emails: [], org: null },
    ]);
  });

  it('drops junk entries and keeps only strings', () => {
    expect(
      groupContactCards(
        'contacts',
        { contacts: [null, 'x', { phones: [7, '+97150'], emails: 'no' }] },
        null
      )
    ).toEqual([{ name: '+97150', phones: ['+97150'], emails: [], org: null }]);
  });
});

describe('groupDownloadUrl', () => {
  const OURS =
    'https://crm.example/storage/v1/object/public/chat-media/account-0a1b2c3d-0000-4000-8000-000000000001/inbound/123-a.pdf';
  const OPENED =
    '/api/media/chat-media/account-0a1b2c3d-0000-4000-8000-000000000001/inbound/123-a.pdf';

  it('offers the file name on a file of our own storage', () => {
    const want = `${OPENED}?download=Trade%20%26%20licence.pdf`;
    expect(groupDownloadUrl(OURS, 'Trade & licence.pdf')).toBe(want);
    // The path the screen already made of it, with or without a version.
    expect(groupDownloadUrl(OPENED, 'Trade & licence.pdf')).toBe(want);
    expect(groupDownloadUrl(`${OURS}?v=7`, 'a.pdf')).toBe(
      `${OPENED}?v=7&download=a.pdf`
    );
  });

  it('leaves a gateway link, and a file with no name, alone', () => {
    expect(groupDownloadUrl(LINK, 'a.pdf')).toBe(LINK);
    expect(groupDownloadUrl(OURS, null)).toBe(OURS);
  });
});
