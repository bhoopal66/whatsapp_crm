// ============================================================
// GET /api/v1/templates: the workspace's message templates as a client
// needs them to send one (POST /api/v1/messages, type "template").
//
// One row per name and language (`onePerTemplate`, the composer's own
// choice when two teammates saved the same template). Drafts and
// templates gone from Meta are left out (`offerTemplates`). Each
// template says whether the Meta Cloud API number can send it now
// (`sendable`) and, if not, why (`blocked`): the picker's own rules
// (lib/whatsapp/template-offer.ts), so the API never offers what the
// composer would refuse. A linked-device number (Whapi, OpenWA) renders
// any listed template itself.
// ============================================================

import { extractVariableKeys } from '@/lib/whatsapp/template-validators';
import { onePerTemplate } from '@/lib/whatsapp/template-body';
import {
  offerTemplates,
  type TemplateBlock,
} from '@/lib/whatsapp/template-offer';
import type { MessageTemplate } from '@/types';

export const TEMPLATE_COLUMNS =
  'id, name, language, category, status, header_type, header_content, body_text, footer_text, buttons, meta_template_id, submission_error, created_at, updated_at';

export interface ApiTemplate {
  id: string;
  name: string;
  language: string;
  category: string | null;
  status: string;
  /** Can the Meta Cloud API number send it now. */
  sendable: boolean;
  /** Why not: not_approved, waiting (in review) or paused. */
  blocked: TemplateBlock | null;
  body: string;
  /**
   * The body's variables in the order `template.params` fills them:
   * "1", "2"… for positional ones, or the names of a NAMED template in
   * sorted order (extractVariableKeys), which need not be the order they
   * appear in the text.
   */
  variables: string[];
  header: { type: string; text: string | null } | null;
  footer: string | null;
  buttons: { type: string; text: string }[];
  updated_at: string;
}

/** A selected `TEMPLATE_COLUMNS` row (nullable columns arrive as null). */
export type TemplateRow = MessageTemplate & { updated_at?: string };

const str = (v: unknown): string | null =>
  typeof v === 'string' && v !== '' ? v : null;

function serialize(
  row: TemplateRow,
  blocked: TemplateBlock | null
): ApiTemplate {
  const body = str(row.body_text) ?? '';
  const headerType = str(row.header_type);
  const buttons = Array.isArray(row.buttons) ? row.buttons : [];
  return {
    id: row.id,
    name: row.name,
    language: row.language ?? 'en_US',
    category: str(row.category),
    status: row.status ?? 'DRAFT',
    sendable: blocked === null,
    blocked,
    body,
    variables: extractVariableKeys(body),
    header: headerType
      ? {
          type: headerType,
          text: headerType === 'text' ? str(row.header_content) : null,
        }
      : null,
    footer: str(row.footer_text),
    // A stored row is not trusted to match its type: keep well-formed
    // buttons only.
    buttons: (buttons as unknown[])
      .filter(
        (b): b is { type: string; text?: unknown } =>
          !!b &&
          typeof b === 'object' &&
          typeof (b as { type?: unknown }).type === 'string'
      )
      .map((b) => ({ type: b.type, text: String(b.text ?? '') })),
    updated_at: String(row.updated_at ?? row.created_at ?? ''),
  };
}

/**
 * The templates to list, sendable ones first, then by name and language.
 * `sendableOnly` drops the blocked ones.
 */
export function listTemplates(
  rows: readonly TemplateRow[],
  sendableOnly: boolean
): ApiTemplate[] {
  const offer = offerTemplates(onePerTemplate(rows), 'meta');
  const out = [
    ...offer.offered.map((r) => serialize(r, null)),
    ...(sendableOnly
      ? []
      : offer.blocked.map((b) => serialize(b.template, b.reason))),
  ];
  return out.sort(
    (a, b) =>
      Number(b.sendable) - Number(a.sendable) ||
      a.name.localeCompare(b.name) ||
      a.language.localeCompare(b.language)
  );
}
