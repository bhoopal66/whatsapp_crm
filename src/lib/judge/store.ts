/**
 * The judgment layer's database calls (migrations 247 and 250), all service-role
 * RPCs confined by the SQL to the caller's ACTIVE account. Reads, the
 * judgment log, the person's decision and the weekly precision: nothing
 * here files, links, rejects or changes a case (R1; judge.test.ts reads
 * this file).
 */
import type { SupabaseClient } from '@supabase/supabase-js';

import { parseSettings, type JudgeSettings } from './bands';

export const JUDGE_REFUSALS = [
  'NOT_ALLOWED',
  'ITEM_NOT_FOUND',
  'TRAY_NOT_FOUND',
  'CASE_NOT_FOUND',
  'INVALID',
  'STALE',
] as const;
export type JudgeRefusal = (typeof JUDGE_REFUSALS)[number];

export class JudgeRefusedError extends Error {
  override readonly name = 'JudgeRefusedError';
  constructor(readonly reason: JudgeRefusal) {
    super(`judge refused: ${reason}`);
  }
}

export class JudgeStoreError extends Error {
  override readonly name = 'JudgeStoreError';
  constructor(
    readonly fn: string,
    readonly code: string | null
  ) {
    super(`judge: ${fn} failed`);
  }
}

export interface ItemCandidate {
  caseId: string;
  caseNumber: string | null;
  bankCode: string;
  product: string | null;
  legalName: string | null;
  byRef: boolean;
  missing: string[];
}

export interface ItemInput {
  item: {
    id: string;
    kind: string | null;
    bankCode: string | null;
    docKey: string | null;
    caseRef: string | null;
    companyName: string | null;
    note: string | null;
    originalName: string | null;
    mime: string | null;
    storagePath: string | null;
    sizeBytes: number | null;
    queueBankCode: string | null;
    queueReason: string | null;
  };
  banks: { code: string; name: string }[];
  checklists: Record<string, { docKey: string; label: string }[]>;
  candidates: ItemCandidate[];
}

/** 250's desk_jev_tray_input: one open tray document, for its sorters. */
export interface TrayInput {
  tray: {
    id: string;
    reason: string | null;
    documentKind: string | null;
    mime: string | null;
    /** the customer's own words; masked before anything leaves the app */
    caption: string | null;
    originalName: string | null;
    storageBucket: string | null;
    storagePath: string | null;
    mediaUrl: string | null;
  };
  /** every bank the tray's candidates name (J2 is asked only without) */
  candidateBanks: string[];
  banks: { code: string; name: string }[];
  checklists: Record<string, { docKey: string; label: string }[]>;
  /** the tray's own candidates the actor may file to and read */
  candidates: ItemCandidate[];
}

export interface VersionFile {
  versionKey: string;
  storageBucket: string | null;
  storagePath: string;
  mime: string | null;
}

/** One row for desk_jev_record: shape-checked again by the SQL. */
export interface JudgmentRow {
  question_id: string;
  question_version: string;
  sub_key?: string | null;
  bank_code?: string | null;
  state_sha256: string;
  mode: 'shadow' | 'live';
  answer?: string | null;
  p?: number | null;
  probabilities?: Record<string, number> | null;
  band: 'strong' | 'possible' | 'none';
  band_shown?: 'strong' | 'possible' | 'none' | null;
  latency_ms?: number | null;
  error_code?: string | null;
}

export interface PrecisionRow {
  questionId: string;
  questionVersion: string;
  bankCode: string;
  strongTotal: number;
  strongCorrect: number;
  precision: number;
  demoted: boolean;
}

type Rpc = Pick<SupabaseClient, 'rpc'>;
type Raw = Record<string, unknown>;
const s = (v: unknown): string | null => (typeof v === 'string' ? v : null);
const n = (v: unknown): number | null => {
  const x = typeof v === 'number' ? v : Number(v);
  return v === null || v === undefined || !Number.isFinite(x) ? null : x;
};

export class JudgeStore {
  constructor(private readonly db: Rpc) {}

  private async call(fn: string, args: Raw): Promise<unknown> {
    const { data, error } = await this.db.rpc(fn, args);
    if (error) {
      const e = error as { code?: string; hint?: string | null };
      if (
        typeof e.hint === 'string' &&
        (JUDGE_REFUSALS as readonly string[]).includes(e.hint)
      )
        throw new JudgeRefusedError(e.hint as JudgeRefusal);
      throw new JudgeStoreError(fn, e.code ?? null);
    }
    return data;
  }

  async settings(actor: string, account: string): Promise<JudgeSettings> {
    return parseSettings(
      await this.call('desk_jev_settings_get', {
        p_actor: actor,
        p_account: account,
      })
    );
  }

  async setSettings(
    actor: string,
    account: string,
    v: {
      enabled: boolean;
      mode: 'shadow' | 'live';
      strongMin: number;
      possibleMin: number;
      marginMin: number;
      targetPrecision: number;
      thresholds: JudgeSettings['thresholds'];
      resetDemotions: boolean;
      expectedUpdatedAt: string | null;
    }
  ): Promise<void> {
    await this.call('desk_jev_settings_set', {
      p_actor: actor,
      p_account: account,
      p_enabled: v.enabled,
      p_mode: v.mode,
      p_strong: v.strongMin,
      p_possible: v.possibleMin,
      p_margin: v.marginMin,
      p_target: v.targetPrecision,
      p_thresholds: v.thresholds,
      p_reset_demotions: v.resetDemotions,
      p_expected: v.expectedUpdatedAt,
    });
  }

  async itemInput(
    actor: string,
    account: string,
    itemId: string
  ): Promise<ItemInput> {
    const raw = ((await this.call('desk_jev_item_input', {
      p_actor: actor,
      p_account: account,
      p_item: itemId,
    })) ?? {}) as Raw;
    const it = (raw.item ?? {}) as Raw;
    return {
      item: {
        id: s(it.id) ?? itemId,
        kind: s(it.kind),
        bankCode: s(it.bank_code),
        docKey: s(it.doc_key),
        caseRef: s(it.case_ref),
        companyName: s(it.company_name),
        note: s(it.note),
        originalName: s(it.original_name),
        mime: s(it.mime),
        storagePath: s(it.storage_path),
        sizeBytes: n(it.size_bytes),
        queueBankCode: s(it.queue_bank_code),
        queueReason: s(it.queue_reason),
      },
      ...parseContext(raw),
    };
  }

  /** 250: one open tray document the actor may sort (TRAY_NOT_FOUND). */
  async trayInput(
    actor: string,
    account: string,
    trayId: string
  ): Promise<TrayInput> {
    const raw = ((await this.call('desk_jev_tray_input', {
      p_actor: actor,
      p_account: account,
      p_tray: trayId,
    })) ?? {}) as Raw;
    const t = (raw.tray ?? {}) as Raw;
    return {
      tray: {
        id: s(t.id) ?? trayId,
        reason: s(t.reason),
        documentKind: s(t.document_kind),
        mime: s(t.mime),
        caption: s(t.caption),
        originalName: s(t.original_name),
        storageBucket: s(t.storage_bucket),
        storagePath: s(t.storage_path),
        mediaUrl: s(t.media_url),
      },
      candidateBanks: (Array.isArray(raw.candidate_banks)
        ? (raw.candidate_banks as unknown[])
        : []
      ).filter(
        (b): b is string => typeof b === 'string' && /^[A-Z0-9_]{2,32}$/.test(b)
      ),
      ...parseContext(raw),
    };
  }

  async versions(
    actor: string,
    account: string,
    itemId: string,
    caseId: string,
    docKey: string
  ): Promise<VersionFile[]> {
    return parseVersions(
      (await this.call('desk_jev_versions', {
        p_actor: actor,
        p_account: account,
        p_item: itemId,
        p_case: caseId,
        p_doc_key: docKey,
      })) as Raw[] | null
    );
  }

  async trayVersions(
    actor: string,
    account: string,
    trayId: string,
    caseId: string,
    docKey: string
  ): Promise<VersionFile[]> {
    return parseVersions(
      (await this.call('desk_jev_tray_versions', {
        p_actor: actor,
        p_account: account,
        p_tray: trayId,
        p_case: caseId,
        p_doc_key: docKey,
      })) as Raw[] | null
    );
  }

  async record(
    account: string,
    itemId: string,
    rows: JudgmentRow[]
  ): Promise<number> {
    if (rows.length === 0) return 0;
    return (
      n(
        await this.call('desk_jev_record', {
          p_account: account,
          p_item: itemId,
          p_rows: rows,
        })
      ) ?? 0
    );
  }

  /** 250: judgments about a tray document (shape-checked by the SQL). */
  async recordTray(
    account: string,
    trayId: string,
    rows: JudgmentRow[]
  ): Promise<number> {
    if (rows.length === 0) return 0;
    return (
      n(
        await this.call('desk_jev_tray_record', {
          p_account: account,
          p_tray: trayId,
          p_rows: rows,
        })
      ) ?? 0
    );
  }

  /** 250: after a person filed or dismissed a tray document (230). */
  async decideFromTray(
    actor: string,
    account: string,
    trayId: string
  ): Promise<number> {
    return (
      n(
        await this.call('desk_jev_tray_decide', {
          p_actor: actor,
          p_account: account,
          p_tray: trayId,
        })
      ) ?? 0
    );
  }

  /** After a person filed the item (220's intake_file / _new_case). */
  async decideFromItem(
    actor: string,
    account: string,
    itemId: string
  ): Promise<number> {
    return (
      n(
        await this.call('desk_jev_decide_from_item', {
          p_actor: actor,
          p_account: account,
          p_item: itemId,
        })
      ) ?? 0
    );
  }

  async precisionReport(
    actor: string,
    account: string,
    days: number
  ): Promise<{ target: number; rows: PrecisionRow[] }> {
    const raw = ((await this.call('desk_jev_precision_report', {
      p_actor: actor,
      p_account: account,
      p_days: days,
    })) ?? {}) as Raw;
    return {
      target: n(raw.target) ?? 0.98,
      rows: (Array.isArray(raw.rows) ? (raw.rows as Raw[]) : []).map((r) => ({
        questionId: String(r.question_id),
        questionVersion: String(r.question_version),
        bankCode: String(r.bank_code),
        strongTotal: n(r.strong_total) ?? 0,
        strongCorrect: n(r.strong_correct) ?? 0,
        precision: n(r.precision) ?? 0,
        demoted: r.demoted === true,
      })),
    };
  }
}

/** Banks, checklists and candidate cases: the same shape in 247 and 250. */
function parseContext(
  raw: Raw
): Pick<ItemInput, 'banks' | 'checklists' | 'candidates'> {
  const checklists: ItemInput['checklists'] = {};
  for (const [bank, docs] of Object.entries((raw.checklists ?? {}) as Raw))
    checklists[bank] = (Array.isArray(docs) ? docs : [])
      .map((d: Raw) => ({
        docKey: s(d.doc_key) ?? '',
        label: s(d.label) ?? '',
      }))
      .filter((d) => /^[a-z0-9_]{1,64}$/.test(d.docKey) && d.label);
  return {
    banks: (Array.isArray(raw.banks) ? (raw.banks as Raw[]) : [])
      .map((b) => ({ code: s(b.code) ?? '', name: s(b.name) ?? '' }))
      .filter((b) => /^[A-Z0-9_]{2,32}$/.test(b.code)),
    checklists,
    candidates: (Array.isArray(raw.candidates) ? (raw.candidates as Raw[]) : [])
      .filter((c) => typeof c.case_id === 'string')
      .map((c) => ({
        caseId: String(c.case_id),
        caseNumber: s(c.case_number),
        bankCode: s(c.bank_code) ?? '',
        product: s(c.product),
        legalName: s(c.legal_name),
        byRef: c.by_ref === true,
        missing: Array.isArray(c.missing)
          ? (c.missing as unknown[]).filter(
              (x): x is string => typeof x === 'string'
            )
          : [],
      })),
  };
}

function parseVersions(rows: Raw[] | null): VersionFile[] {
  return (rows ?? [])
    .filter((r) => typeof r.storage_path === 'string')
    .map((r) => ({
      versionKey: s(r.version_key) ?? 'v1',
      storageBucket: s(r.storage_bucket),
      storagePath: String(r.storage_path),
      mime: s(r.mime),
    }));
}
