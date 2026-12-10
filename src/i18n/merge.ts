type Json = { [key: string]: unknown };

const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * `overlay` laid over `base`, key by key: a key the overlay lacks keeps
 * the base's value, so a locale file may hold only some namespaces (the
 * Assistant panel's Hindi, Arabic and Chinese) and every other string
 * stays English. Neither input is changed.
 */
export function mergeMessages<T extends Json>(base: T, overlay: Json): T {
  const out: Json = { ...base };
  for (const [k, v] of Object.entries(overlay)) {
    const b = out[k];
    out[k] = isObject(b) && isObject(v) ? mergeMessages(b, v) : v;
  }
  return out as T;
}

/** Locales written right to left. */
export const RTL_LOCALES: ReadonlySet<string> = new Set([
  'ar',
  'he',
  'fa',
  'ur',
]);

export const isRtlLocale = (locale: string): boolean =>
  RTL_LOCALES.has(locale.toLowerCase().split('-')[0]);

/**
 * Locales whose file holds only the Assistant panel (laid over English
 * by request.ts). Tests that expect a whole catalogue skip them.
 */
export const OVERLAY_LOCALES: readonly string[] = ['hi', 'ar', 'zh'];
