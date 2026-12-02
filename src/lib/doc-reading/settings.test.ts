import { describe, expect, it } from 'vitest';

import {
  DEFAULT_DOC_READING_SETTINGS,
  parseSettingsBody,
  parseSettingsResponse,
  settingsFromRow,
} from './settings';

describe('settingsFromRow', () => {
  it('is all off with the pre-filled values when there is no row', () => {
    expect(settingsFromRow(null)).toEqual(DEFAULT_DOC_READING_SETTINGS);
    expect(DEFAULT_DOC_READING_SETTINGS).toMatchObject({
      enabled: false,
      aiVision: false,
      enhance: false,
      creativity: 1,
      factor: 2,
    });
  });

  it('reads a saved row', () => {
    expect(
      settingsFromRow({
        enabled: true,
        ai_vision: false,
        enhance: true,
        enhance_creativity: 0,
        enhance_factor: 4,
        updated_at: '2026-12-01T00:00:00Z',
      })
    ).toEqual({
      enabled: true,
      aiVision: false,
      enhance: true,
      creativity: 0,
      factor: 4,
      updatedAt: '2026-12-01T00:00:00Z',
    });
  });
});

describe('parseSettingsBody', () => {
  const ok = {
    enabled: true,
    aiVision: true,
    enhance: false,
    creativity: 2,
    factor: 1,
    expectedUpdatedAt: null,
  };
  it('accepts a full, in-range body', () => {
    expect(parseSettingsBody(ok)).toEqual(ok);
  });
  it('refuses missing or out-of-range values', () => {
    expect(parseSettingsBody({ ...ok, creativity: 9 })).toBeNull();
    expect(parseSettingsBody({ ...ok, creativity: 1.5 })).toBeNull();
    expect(parseSettingsBody({ ...ok, factor: 3 })).toBeNull();
    expect(parseSettingsBody({ ...ok, enabled: 'yes' })).toBeNull();
    expect(parseSettingsBody({ ...ok, expectedUpdatedAt: 5 })).toBeNull();
    expect(parseSettingsBody(null)).toBeNull();
  });
});

describe('parseSettingsResponse', () => {
  it('reads the settings and what the server can do', () => {
    expect(
      parseSettingsResponse({
        settings: { enabled: true, creativity: 3, factor: 2 },
        capabilities: { jev: true, enhancer: false },
      })
    ).toEqual({
      settings: {
        enabled: true,
        aiVision: false,
        enhance: false,
        creativity: 3,
        factor: 2,
        updatedAt: null,
      },
      capabilities: {
        jev: true,
        aiKey: false,
        enhancer: false,
        ownLanguageData: false,
      },
    });
    expect(parseSettingsResponse({ settings: {} })).toBeNull();
  });
});
