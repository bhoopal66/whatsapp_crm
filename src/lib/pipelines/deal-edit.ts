// The deal form's edit, like the contact form's (contacts/contact-edit):
// it sends only what the person changed from what the form was filled
// with. Writing every field put the values loaded earlier back over
// whatever a colleague had changed meanwhile.

import { isForecastCategory, type ForecastCategory } from './forecast';
import { normaliseNextStep } from './next-step';
import {
  updateRow,
  type RowWrite,
  type RowWriter,
} from '@/lib/supabase/changed-rows';

/** The form's inputs, as filled or as typed. */
export interface DealInputs {
  title: string;
  value: string;
  currency: string;
  contactId: string;
  stageId: string;
  assignedTo: string;
  expectedCloseDate: string;
  notes: string;
  /** What happens next, and by when (migration 461). */
  nextStep: string;
  nextStepDue: string;
  /** The rep's forecast call (473); '' for none. */
  forecastCategory: string;
}

export interface DealRow {
  title: string;
  value: number;
  currency: string;
  contact_id: string;
  pipeline_id: string;
  stage_id: string;
  assigned_to: string | null;
  notes: string | null;
  expected_close_date: string | null;
  next_step: string | null;
  next_step_due: string | null;
  forecast_category: ForecastCategory | null;
}

/** The inputs as a row. */
export function dealRow(inputs: DealInputs, pipelineId: string): DealRow {
  return {
    title: inputs.title.trim(),
    value: parseFloat(inputs.value) || 0,
    currency: inputs.currency,
    contact_id: inputs.contactId,
    pipeline_id: pipelineId,
    stage_id: inputs.stageId,
    assigned_to: inputs.assignedTo || null,
    notes: inputs.notes.trim() || null,
    expected_close_date: inputs.expectedCloseDate || null,
    // A blank step drops its date: 461 refuses a date with no step.
    ...normaliseNextStep(inputs.nextStep, inputs.nextStepDue),
    forecast_category: isForecastCategory(inputs.forecastCategory)
      ? inputs.forecastCategory
      : null,
  };
}

/** Whether the person has typed anything since the form was filled. */
export function dealFormDirty(filled: DealInputs, typed: DealInputs): boolean {
  return (Object.keys(filled) as (keyof DealInputs)[]).some(
    (key) => filled[key] !== typed[key]
  );
}

/**
 * The fields to write. An input left as it was filled is never sent,
 * even where saving would have tidied it. A stage carries its pipeline:
 * the stage picked here belongs to the pipeline on screen.
 */
export function dealPatch(
  filled: DealInputs,
  typed: DealInputs,
  pipelineId: string
): Partial<DealRow> {
  const before = dealRow(filled, pipelineId);
  const after = dealRow(typed, pipelineId);
  const patch: Partial<Record<keyof DealRow, unknown>> = {};
  for (const key of Object.keys(after) as (keyof DealRow)[])
    if (after[key] !== before[key]) patch[key] = after[key];
  if (patch.stage_id !== undefined) patch.pipeline_id = pipelineId;
  // A cleared step takes its date along, also one a colleague added since
  // the form was filled: 461 refuses a date with no step.
  if (patch.next_step === null) patch.next_step_due = null;
  return patch as Partial<DealRow>;
}

/**
 * What the form's status buttons (won, lost, reopen) write besides the
 * status: the edits typed so far, since the sheet closes after it and they
 * would be gone. Null when one of them emptied a field a deal must have;
 * one that was empty all along (a deleted contact) stands in nobody's way.
 */
export function dealEditsWithStatus(
  filled: DealInputs,
  typed: DealInputs,
  pipelineId: string
): Partial<DealRow> | null {
  const patch = dealPatch(filled, typed, pipelineId);
  return patch.title === '' || patch.contact_id === '' || patch.stage_id === ''
    ? null
    : patch;
}

/** Writes the edit; `unchanged` when there was nothing to write. */
export async function saveDealEdit(
  sb: RowWriter,
  dealId: string,
  filled: DealInputs,
  typed: DealInputs,
  pipelineId: string
): Promise<RowWrite | { kind: 'unchanged' }> {
  const patch = dealPatch(filled, typed, pipelineId);
  if (Object.keys(patch).length === 0) return { kind: 'unchanged' };
  return updateRow(sb, 'deals', dealId, patch);
}

/**
 * Whether the open form takes its props again. `filledFor` is what it
 * shows (a deal's id, 'new', or null while closed): another deal always
 * fills it, the same one only while nothing has been typed.
 */
export function shouldFillDealForm(
  filledFor: string | null,
  showing: string,
  dirty: boolean
): boolean {
  return filledFor !== showing || !dirty;
}
