/**
 * The Upload screen's logic (release 036): which step is showing, what
 * stops the next one, what the submit button says, which tags each file
 * goes with, and how a result reads. Pure: the screen only draws it.
 *
 * The rules of the older single-form upload stay: nothing is
 * pre-selected, a pending document needs its file, and a new case needs
 * its company, licence, bank, product and contact before it can be opened.
 */
import { newCaseMissing, type NewCaseField } from './form-hints';
import { queueReasonKey, type KnownQueueReason } from './intake-form';
import type { ItemKind, ItemResult, ItemTags } from './store';

export const UPLOAD_STEP_COUNT = 3;
export type UploadStep = 1 | 2 | 3;

/** The server's limit (`MAX_UPLOAD_BYTES`), restated for the browser. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_FILES = 10;
export const ACCEPTED_MIME = ['application/pdf', 'image/jpeg', 'image/png'];
export const ACCEPT_ATTR = ACCEPTED_MIME.join(',');

export interface FileRow {
  id: string;
  name: string;
  /** '' = not chosen. */
  docKey: string;
}

export interface FlowDraft {
  kind: ItemKind | '';
  bankCode: string;
  caseRef: string;
  companyName: string;
  tradeLicence: string;
  product: string;
  contactId: string | null;
  files: readonly FileRow[];
  note: string;
}

export const EMPTY_FLOW_DRAFT: FlowDraft = {
  kind: '',
  bankCode: '',
  caseRef: '',
  companyName: '',
  tradeLicence: '',
  product: '',
  contactId: null,
  files: [],
  note: '',
};

/** What the live case lookup says (a summary of `CaseLookupState`). */
export interface LookupSummary {
  status:
    | 'idle'
    | 'typing'
    | 'loading'
    | 'found'
    | 'not_found'
    | 'unavailable'
    | 'error';
  foundBank: string | null;
  foundCaseNumber: string | null;
  foundCompany: string | null;
}

export type Step2Block =
  | { code: 'kind' }
  | { code: 'refTyping' }
  | { code: 'refLooking' }
  | { code: 'refNotFound' }
  | { code: 'refError' }
  | { code: 'bankMismatch' }
  | { code: 'newCaseMissing'; fields: NewCaseField[] };

/** What still stops the move from step 2 (which case) to step 3. */
export function step2Block(
  d: FlowDraft,
  lookup: LookupSummary
): Step2Block | null {
  if (d.kind === '') return { code: 'kind' };
  if (d.kind === 'new_case') {
    const fields = newCaseMissing({
      legalName: d.companyName,
      licence: d.tradeLicence,
      bankCode: d.bankCode,
      product: d.product,
      hasContact: d.contactId !== null,
    });
    return fields.length > 0 ? { code: 'newCaseMissing', fields } : null;
  }
  switch (lookup.status) {
    case 'idle':
    case 'typing':
      return { code: 'refTyping' };
    case 'loading':
      return { code: 'refLooking' };
    case 'not_found':
      return { code: 'refNotFound' };
    case 'error':
      return { code: 'refError' };
    case 'found':
      if (
        d.bankCode !== '' &&
        lookup.foundBank !== null &&
        d.bankCode !== lookup.foundBank
      )
        return { code: 'bankMismatch' };
      return null;
    case 'unavailable':
      return null;
  }
}

export type Step3Block = 'fileNeeded' | 'infoEmpty' | 'tooMany' | null;

/** What still stops the upload itself (step 3). */
export function step3Block(d: FlowDraft): Step3Block {
  if (d.files.length > MAX_FILES) return 'tooMany';
  if (d.kind === 'pending_doc' && d.files.length === 0) return 'fileNeeded';
  if (d.kind === 'info' && d.files.length === 0 && d.note.trim() === '')
    return 'infoEmpty';
  return null;
}

/** The furthest step a person may be on, given what is filled in. */
export function clampStep(
  want: UploadStep,
  d: FlowDraft,
  lookup: LookupSummary
): UploadStep {
  if (want === 1 || d.kind === '') return 1;
  if (want === 2) return 2;
  return step2Block(d, lookup) === null ? 3 : 2;
}

export function prevStep(s: UploadStep): UploadStep {
  return s === 3 ? 2 : 1;
}

/** Opening the flow from elsewhere (a rejected upload): what is known. */
export interface UploadPrefill {
  kind: ItemKind;
  bankCode?: string | null;
  caseRef?: string | null;
  companyName?: string | null;
  tradeLicence?: string | null;
  product?: string | null;
  note?: string | null;
}

export function draftFromPrefill(p: UploadPrefill | null): FlowDraft {
  if (!p) return EMPTY_FLOW_DRAFT;
  const isNew = p.kind === 'new_case';
  return {
    ...EMPTY_FLOW_DRAFT,
    kind: p.kind,
    bankCode: p.bankCode ?? '',
    caseRef: isNew ? '' : (p.caseRef ?? ''),
    companyName: isNew ? (p.companyName ?? '') : '',
    tradeLicence: isNew ? (p.tradeLicence ?? '') : '',
    product: isNew ? (p.product ?? '') : '',
    note: p.note ?? '',
  };
}

/**
 * With an existing case filled in the person goes straight to the file;
 * a new case still has its contact to choose. The screen clamps this once
 * the lookup has answered.
 */
export function initialStep(p: UploadPrefill | null): UploadStep {
  if (!p) return 1;
  if (p.kind === 'new_case') return 2;
  return p.caseRef && p.caseRef.trim() !== '' ? 3 : 2;
}

// ---------- the button ----------

export interface SubmitLabel {
  key:
    | 'files'
    | 'file'
    | 'newCase'
    | 'newCaseFile'
    | 'newCaseFiles'
    | 'info'
    | 'infoFile'
    | 'infoFiles'
    | 'choose';
  values: { count: number; target: string; company: string };
}

/** What the button will do, as the key of the message that says it. */
export function submitLabel(
  d: FlowDraft,
  target: string,
  company: string
): SubmitLabel {
  const count = d.files.length;
  const values = { count, target, company };
  if (d.kind === 'pending_doc')
    return { key: count === 1 ? 'file' : 'files', values };
  if (d.kind === 'info')
    return {
      key: count === 0 ? 'info' : count === 1 ? 'infoFile' : 'infoFiles',
      values,
    };
  if (d.kind === 'new_case')
    return {
      key:
        count === 0 ? 'newCase' : count === 1 ? 'newCaseFile' : 'newCaseFiles',
      values,
    };
  return { key: 'choose', values };
}

/** Where the files go, for the button and the summary. */
export function targetLabel(
  d: FlowDraft,
  lookup: LookupSummary
): { target: string; company: string } {
  if (d.kind === 'new_case')
    return { target: '', company: d.companyName.trim() };
  const target =
    (lookup.status === 'found' ? lookup.foundCaseNumber : null) ??
    d.caseRef.trim().toUpperCase().replace(/\s+/g, '');
  return {
    target,
    company: lookup.status === 'found' ? (lookup.foundCompany ?? '') : '',
  };
}

// ---------- files ----------

export interface IncomingFile {
  name: string;
  size: number;
  type: string;
}

export type FileRefusal = 'tooBig' | 'badType' | 'empty' | 'tooMany';

/** Which of the dropped or picked files can be added, and why not. */
export function acceptFiles<T extends IncomingFile>(
  incoming: readonly T[],
  already: number
): { accepted: T[]; refused: { name: string; reason: FileRefusal }[] } {
  const accepted: T[] = [];
  const refused: { name: string; reason: FileRefusal }[] = [];
  for (const f of incoming) {
    let reason: FileRefusal | null = null;
    if (!ACCEPTED_MIME.includes(f.type.toLowerCase())) reason = 'badType';
    else if (f.size === 0) reason = 'empty';
    else if (f.size > MAX_FILE_BYTES) reason = 'tooBig';
    else if (already + accepted.length >= MAX_FILES) reason = 'tooMany';
    if (reason) refused.push({ name: f.name, reason });
    else accepted.push(f);
  }
  return { accepted, refused };
}

/** The common document types offered as chips. */
export const DEFAULT_CHIP_KEYS = [
  'trade_licence',
  'moa',
  'ejari',
  'passport',
  'emirates_id',
  'bank_statement',
  'kyc_form',
  'other',
] as const;

/**
 * The chips for a file: the workspace's own types first (in its order),
 * then the common ones it does not already list, "Other" always last.
 */
export function chipKeys(workspace: readonly { key: string }[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const w of workspace) {
    if (w.key === 'other' || seen.has(w.key)) continue;
    seen.add(w.key);
    out.push(w.key);
  }
  for (const k of DEFAULT_CHIP_KEYS) {
    if (k === 'other' || seen.has(k)) continue;
    seen.add(k);
    out.push(k);
  }
  out.push('other');
  return out;
}

// ---------- what each file is sent with ----------

export interface PriorResult {
  state: ItemResult['state'];
  caseNumber: string | null;
}

/**
 * The tags one file goes with. A new case opens once, with the first
 * file; the files after it go to that case as pending documents once it
 * exists. If it does not exist yet (the first file is waiting to be
 * sorted) they are sent as the same new case, so the sorter sees them
 * together.
 */
export function tagsForFile(
  d: FlowDraft,
  row: FileRow | null,
  prior: PriorResult | null,
  foundBank: string | null
): ItemTags {
  const note = d.note.trim() === '' ? null : d.note.trim();
  const docKey = row && row.docKey !== '' ? row.docKey : null;
  const bank = d.bankCode !== '' ? d.bankCode : foundBank;
  if (d.kind === 'new_case') {
    if (prior && prior.state === 'filed' && prior.caseNumber)
      return {
        kind: 'pending_doc',
        bankCode: bank,
        caseRef: prior.caseNumber,
        companyName: null,
        tradeLicence: null,
        product: null,
        contactId: null,
        docKey,
        note,
      };
    return {
      kind: 'new_case',
      bankCode: bank,
      caseRef: null,
      companyName: d.companyName.trim() || null,
      tradeLicence: d.tradeLicence.trim() || null,
      product: d.product.trim() || null,
      contactId: d.contactId,
      docKey,
      note,
    };
  }
  return {
    kind: d.kind === '' ? null : d.kind,
    bankCode: bank,
    caseRef: d.caseRef.trim() === '' ? null : d.caseRef.trim(),
    companyName: null,
    tradeLicence: null,
    product: null,
    contactId: null,
    docKey,
    note,
  };
}

// ---------- results ----------

export type ResultOutcome =
  'newCase' | 'filed' | 'duplicate' | 'queued' | 'rejected';

export interface ResultView {
  outcome: ResultOutcome;
  /** The queue reason's message key, when waiting or rejected. */
  reason: KnownQueueReason | 'OTHER' | null;
  /** The code to copy: a new case's caption code, else the case number. */
  copyText: string | null;
}

export function describeResult(
  item: ItemResult,
  wasNewCase: boolean
): ResultView {
  const reason = queueReasonKey(item.queueReason);
  if (item.state === 'duplicate')
    return { outcome: 'duplicate', reason: null, copyText: null };
  if (item.state === 'rejected')
    return { outcome: 'rejected', reason, copyText: null };
  if (item.state === 'untagged')
    return { outcome: 'queued', reason, copyText: null };
  if (wasNewCase && item.captionCode)
    return { outcome: 'newCase', reason: null, copyText: item.captionCode };
  return { outcome: 'filed', reason: null, copyText: item.caseNumber };
}

export type RowStatus =
  | { phase: 'waiting' }
  | { phase: 'sending' }
  | { phase: 'error'; message: string }
  | { phase: 'done'; item: ItemResult; wasNewCase: boolean };

/** Every row has an answer. */
export function allDone(rows: readonly RowStatus[]): boolean {
  return rows.length > 0 && rows.every((r) => r.phase === 'done');
}
