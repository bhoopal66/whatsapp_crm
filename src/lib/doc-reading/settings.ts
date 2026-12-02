/**
 * Document reading settings (migration 386, doc_reading_settings): pure
 * shaping of the row and of the panel's save, so both are tested. No row
 * means everything off, with the pre-filled values below.
 */

export const CREATIVITY_MIN = 0;
export const CREATIVITY_MAX = 8;
export const ENHANCE_FACTORS = [1, 2, 4] as const;

export interface DocReadingSettings {
  enabled: boolean;
  aiVision: boolean;
  enhance: boolean;
  /** 0 (keep fine text exactly) … 8; low levels are for documents. */
  creativity: number;
  factor: (typeof ENHANCE_FACTORS)[number];
  /** The saved row's version; null before the first save. */
  updatedAt: string | null;
}

export const DEFAULT_DOC_READING_SETTINGS: DocReadingSettings = {
  enabled: false,
  aiVision: false,
  enhance: false,
  creativity: 1,
  factor: 2,
  updatedAt: null,
};

/** What the server can do for the panel's status lines. */
export interface DocReadingCapabilities {
  /** Jev can be asked for this workspace (key and allow-list). */
  jev: boolean;
  /** The workspace has an AI provider key. */
  aiKey: boolean;
  /** IMAGE_SR_URL and IMAGE_SR_TOKEN are set. */
  enhancer: boolean;
  /** TESSERACT_LANG_PATH is set (else the copy shipped with the app). */
  ownLanguageData: boolean;
}

const isFactor = (n: unknown): n is DocReadingSettings['factor'] =>
  (ENHANCE_FACTORS as readonly unknown[]).includes(n);

const isCreativity = (n: unknown): n is number =>
  typeof n === 'number' &&
  Number.isInteger(n) &&
  n >= CREATIVITY_MIN &&
  n <= CREATIVITY_MAX;

export function settingsFromRow(row: unknown): DocReadingSettings {
  if (!row || typeof row !== 'object') return DEFAULT_DOC_READING_SETTINGS;
  const r = row as Record<string, unknown>;
  return {
    enabled: r.enabled === true,
    aiVision: r.ai_vision === true,
    enhance: r.enhance === true,
    creativity: isCreativity(r.enhance_creativity)
      ? r.enhance_creativity
      : DEFAULT_DOC_READING_SETTINGS.creativity,
    factor: isFactor(r.enhance_factor)
      ? r.enhance_factor
      : DEFAULT_DOC_READING_SETTINGS.factor,
    updatedAt: typeof r.updated_at === 'string' ? r.updated_at : null,
  };
}

/** The PUT body, checked; null when any value is missing or out of range. */
export function parseSettingsBody(body: unknown): {
  enabled: boolean;
  aiVision: boolean;
  enhance: boolean;
  creativity: number;
  factor: DocReadingSettings['factor'];
  expectedUpdatedAt: string | null;
} | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (
    typeof b.enabled !== 'boolean' ||
    typeof b.aiVision !== 'boolean' ||
    typeof b.enhance !== 'boolean' ||
    !isCreativity(b.creativity) ||
    !isFactor(b.factor)
  )
    return null;
  const expected = b.expectedUpdatedAt;
  if (
    expected !== null &&
    expected !== undefined &&
    typeof expected !== 'string'
  )
    return null;
  return {
    enabled: b.enabled,
    aiVision: b.aiVision,
    enhance: b.enhance,
    creativity: b.creativity,
    factor: b.factor,
    expectedUpdatedAt: typeof expected === 'string' ? expected : null,
  };
}

/** GET /api/doc-reading/settings, read in the browser. */
export function parseSettingsResponse(json: unknown): {
  settings: DocReadingSettings;
  capabilities: DocReadingCapabilities;
} | null {
  if (!json || typeof json !== 'object') return null;
  const j = json as Record<string, unknown>;
  const s = j.settings as Record<string, unknown> | undefined;
  const c = j.capabilities as Record<string, unknown> | undefined;
  if (!s || typeof s !== 'object' || !c || typeof c !== 'object') return null;
  return {
    settings: {
      enabled: s.enabled === true,
      aiVision: s.aiVision === true,
      enhance: s.enhance === true,
      creativity: isCreativity(s.creativity)
        ? s.creativity
        : DEFAULT_DOC_READING_SETTINGS.creativity,
      factor: isFactor(s.factor)
        ? s.factor
        : DEFAULT_DOC_READING_SETTINGS.factor,
      updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : null,
    },
    capabilities: {
      jev: c.jev === true,
      aiKey: c.aiKey === true,
      enhancer: c.enhancer === true,
      ownLanguageData: c.ownLanguageData === true,
    },
  };
}
