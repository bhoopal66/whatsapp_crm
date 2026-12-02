/**
 * Conversion chance settings (migration 387): the switch and what this
 * server can do. Client-safe.
 */

export interface ConversionSettings {
  enabled: boolean;
  /** The row's updated_at (the version the PUT checks); null = no row. */
  updatedAt: string | null;
}

export interface ConversionCapabilities {
  /** CONVERSION_SERVER_URL and _TOKEN are set. */
  configured: boolean;
  /** A usable OpenAI key is saved and the AI switch is on. */
  openAiKey: boolean;
}

/** A row (or none: off). */
export function conversionSettingsFromRow(row: unknown): ConversionSettings {
  const r = (row && typeof row === 'object' ? row : {}) as Record<
    string,
    unknown
  >;
  return {
    enabled: r.enabled === true,
    updatedAt: typeof r.updated_at === 'string' ? r.updated_at : null,
  };
}

/** The PUT body; null when it is not one. */
export function parseConversionSettingsBody(
  raw: unknown
): { enabled: boolean; expectedUpdatedAt: string | null } | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.enabled !== 'boolean') return null;
  const at = r.expectedUpdatedAt;
  if (at !== null && at !== undefined && typeof at !== 'string') return null;
  if (typeof at === 'string' && Number.isNaN(Date.parse(at))) return null;
  return { enabled: r.enabled, expectedUpdatedAt: at ?? null };
}

/** The GET answer, checked. */
export function parseConversionSettingsResponse(
  raw: unknown
): {
  settings: ConversionSettings;
  capabilities: ConversionCapabilities;
} | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const s = r.settings as Record<string, unknown> | undefined;
  const c = r.capabilities as Record<string, unknown> | undefined;
  if (!s || typeof s.enabled !== 'boolean') return null;
  if (
    !c ||
    typeof c.configured !== 'boolean' ||
    typeof c.openAiKey !== 'boolean'
  )
    return null;
  return {
    settings: {
      enabled: s.enabled,
      updatedAt: typeof s.updatedAt === 'string' ? s.updatedAt : null,
    },
    capabilities: { configured: c.configured, openAiKey: c.openAiKey },
  };
}
