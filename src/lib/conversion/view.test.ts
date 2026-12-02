import { describe, expect, it } from 'vitest';

import {
  conversionSettingsFromRow,
  parseConversionSettingsBody,
  parseConversionSettingsResponse,
} from './settings';
import {
  conversionBlock,
  parseConversionView,
  scoreFromRow,
  type ConversionStatus,
} from './view';

const ROW = {
  id: 's1',
  created_at: '2026-12-01T00:00:00Z',
  requested_by: 'u1',
  model_p: 0.423,
  taamul_p: 57,
  band: 'medium',
  turns: [
    { turn: 1, speaker: 'customer', probability: 0.3 },
    { turn: 2, speaker: 'boss', probability: 0.3 },
  ],
  factors: [
    { code: 'documents', kind: 'points', value: 10, applied: 10, count: 2 },
    { code: 'unknown', kind: 'points', value: 1, applied: 1 },
  ],
  model_version: 'deepmost-0.5.2',
};

const STATUS: ConversionStatus = {
  enabled: true,
  configured: true,
  openAiKey: true,
  personal: false,
  notSales: false,
};

describe('scoreFromRow', () => {
  it('shapes a row and drops what it does not know', () => {
    const s = scoreFromRow(ROW, new Map([['u1', 'Agent One']]))!;
    expect(s).toMatchObject({
      id: 's1',
      modelPercent: 42,
      taamulPercent: 57,
      band: 'medium',
      requestedBy: { id: 'u1', name: 'Agent One' },
      model: 'deepmost-0.5.2',
    });
    expect(s.turns).toHaveLength(1);
    expect(s.factors).toEqual([
      { code: 'documents', kind: 'points', value: 10, applied: 10, count: 2 },
    ]);
    expect(scoreFromRow({ ...ROW, band: 'great' })).toBeNull();
    expect(scoreFromRow(null)).toBeNull();
  });
});

describe('parseConversionView', () => {
  it('accepts the API answer and rejects a wrong shape', () => {
    const score = scoreFromRow(ROW)!;
    expect(
      parseConversionView({ status: STATUS, latest: score, history: [score] })
    ).toEqual({ status: STATUS, latest: score, history: [score] });
    expect(parseConversionView({ status: { enabled: true } })).toBeNull();
    expect(
      parseConversionView({ status: STATUS, latest: null, history: [{}] })
    ).toEqual({ status: STATUS, latest: null, history: [] });
  });
});

describe('conversionBlock', () => {
  it('names the first reason the button is not offered', () => {
    expect(conversionBlock(STATUS, true)).toBeNull();
    expect(
      conversionBlock({ ...STATUS, personal: true, enabled: false }, true)
    ).toBe('personal');
    expect(conversionBlock({ ...STATUS, notSales: true }, true)).toBe(
      'not_sales'
    );
    expect(conversionBlock({ ...STATUS, enabled: false }, true)).toBe(
      'disabled'
    );
    expect(conversionBlock({ ...STATUS, configured: false }, true)).toBe(
      'not_configured'
    );
    expect(conversionBlock({ ...STATUS, openAiKey: false }, true)).toBe(
      'no_openai_key'
    );
    expect(conversionBlock(STATUS, false)).toBe('no_permission');
  });
});

describe('settings', () => {
  it('reads a row, or no row as off', () => {
    expect(conversionSettingsFromRow(null)).toEqual({
      enabled: false,
      updatedAt: null,
    });
    expect(
      conversionSettingsFromRow({
        enabled: true,
        updated_at: '2026-12-01T00:00:00Z',
      })
    ).toEqual({ enabled: true, updatedAt: '2026-12-01T00:00:00Z' });
  });

  it('checks the PUT body', () => {
    expect(parseConversionSettingsBody({ enabled: true })).toEqual({
      enabled: true,
      expectedUpdatedAt: null,
    });
    expect(
      parseConversionSettingsBody({
        enabled: false,
        expectedUpdatedAt: '2026-12-01T00:00:00Z',
      })
    ).toEqual({ enabled: false, expectedUpdatedAt: '2026-12-01T00:00:00Z' });
    expect(parseConversionSettingsBody({ enabled: 'yes' })).toBeNull();
    expect(
      parseConversionSettingsBody({ enabled: true, expectedUpdatedAt: 'soon' })
    ).toBeNull();
    expect(parseConversionSettingsBody(null)).toBeNull();
  });

  it('checks the GET answer', () => {
    expect(
      parseConversionSettingsResponse({
        settings: { enabled: false, updatedAt: null },
        capabilities: { configured: true, openAiKey: false },
      })
    ).toEqual({
      settings: { enabled: false, updatedAt: null },
      capabilities: { configured: true, openAiKey: false },
    });
    expect(
      parseConversionSettingsResponse({ settings: { enabled: true } })
    ).toBeNull();
  });
});
