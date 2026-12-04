import { describe, expect, it } from 'vitest';

import { READING_STATUSES } from './verdict';
import {
  canConfirmStatus,
  canRetryStatus,
  parseReadingsResponse,
  readingBadge,
  readingView,
  shownText,
} from './view';

const ROW = {
  id: 'r1',
  document_id: 'd1',
  status: 'needs_check',
  engine: 'tesseract',
  enhanced: true,
  enhanced_path: 'account-a/doc-enhanced/d1.png',
  read_text: 'ID 784',
  corrected_text: null,
  fields: { id_number: '784-1', bad: 3 },
  missing_fields: ['name', 7],
  doc_type: 'emirates_id',
  last_error: null,
  read_at: '2026-12-01T10:00:00Z',
  confirmed_at: null,
};

describe('readingView', () => {
  it('shapes a row, dropping values of the wrong type', () => {
    const v = readingView(ROW, '/api/media/x?g=1');
    expect(v).toMatchObject({
      id: 'r1',
      documentId: 'd1',
      status: 'needs_check',
      engine: 'tesseract',
      enhanced: true,
      enhancedUrl: '/api/media/x?g=1',
      text: 'ID 784',
      fields: { id_number: '784-1' },
      missingFields: ['name'],
    });
  });

  it('refuses a row without its id, document or a known status', () => {
    expect(readingView({ ...ROW, status: 'weird' })).toBeNull();
    expect(readingView({ ...ROW, id: null })).toBeNull();
    expect(readingView(null)).toBeNull();
  });
});

describe('parseReadingsResponse', () => {
  it('indexes the readings by document', () => {
    const v = readingView(ROW)!;
    expect(
      parseReadingsResponse({ enabled: true, readings: [v, { id: 1 }] })
    ).toEqual({ enabled: true, byDocument: { d1: v } });
    expect(parseReadingsResponse({ readings: [] })).toEqual({
      enabled: false,
      byDocument: {},
    });
    expect(parseReadingsResponse({})).toBeNull();
  });
});

describe('badges and actions', () => {
  it('gives every status a badge', () => {
    for (const s of READING_STATUSES) expect(readingBadge(s).key).toBeTruthy();
    expect(readingBadge('needs_check')).toEqual({
      key: 'needsCheck',
      tone: 'warning',
    });
  });

  it('confirms only read text, and requeues what is finished', () => {
    expect(canConfirmStatus('needs_check')).toBe(true);
    expect(canConfirmStatus('unreadable')).toBe(false);
    expect(canRetryStatus(null)).toBe(true);
    expect(canRetryStatus('failed')).toBe(true);
    expect(canRetryStatus('confirmed')).toBe(false);
    expect(canRetryStatus('reading')).toBe(false);
  });

  it('shows the corrected text over what was read', () => {
    const v = readingView({ ...ROW, corrected_text: 'ID 784-1' })!;
    expect(shownText(v)).toBe('ID 784-1');
  });
});
