/**
 * Jev's J9 on a case's files (migration 394): "this file looks like a
 * re-scan of that earlier version", as the case's files screen shows it,
 * and the person's yes / no on it. Pure, so it is tested without a
 * database. The database decides who sees and who answers; advice only.
 */

/** The bands shown; 'none' never reaches the screen. */
export type RescanBand = 'strong' | 'possible';
export type RescanDecision = 'yes' | 'no';

export interface FileRescan {
  /** The new file Jev looked at. */
  fileId: string;
  questionId: string;
  /** The earlier version it looks like a re-scan of. */
  comparedFileId: string;
  comparedVersion: number | null;
  band: RescanBand;
  /** What a person answered, null until someone does. */
  decision: RescanDecision | null;
}

const J9 = /^J9[a-c]$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isRescanDecision(v: unknown): v is RescanDecision {
  return v === 'yes' || v === 'no';
}

/**
 * 394's desk_file_judgments_shown rows. Fails closed a second time after
 * the database: a row is kept only with a J9 question, two file ids, a
 * Strong or Possible band and, if any, a yes / no decision; one per file
 * and earlier version (the first).
 */
export function parseFileRescans(rows: unknown): FileRescan[] {
  if (!Array.isArray(rows)) return [];
  const seen = new Set<string>();
  const out: FileRescan[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const fileId = r.file_id;
    const compared = r.compared_file_id;
    if (typeof fileId !== 'string' || !UUID.test(fileId)) continue;
    if (typeof compared !== 'string' || !UUID.test(compared)) continue;
    if (typeof r.question_id !== 'string' || !J9.test(r.question_id)) continue;
    if (r.band !== 'strong' && r.band !== 'possible') continue;
    const decision = r.human_decision ?? null;
    if (decision !== null && !isRescanDecision(decision)) continue;
    const key = `${fileId}:${compared}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const v = Number(r.compared_version);
    out.push({
      fileId,
      questionId: r.question_id,
      comparedFileId: compared,
      comparedVersion: Number.isInteger(v) && v > 0 ? v : null,
      band: r.band,
      decision,
    });
  }
  return out;
}

/** The route's answer, as the screen reads it; anything else is none. */
export function parseRescansBody(json: unknown): FileRescan[] {
  const body = json && typeof json === 'object' ? json : {};
  const list = (body as { rescans?: unknown }).rescans;
  return Array.isArray(list)
    ? parseFileRescans(
        list.map((x) => {
          const r = (x ?? {}) as Record<string, unknown>;
          return {
            file_id: r.fileId,
            question_id: r.questionId,
            compared_file_id: r.comparedFileId,
            compared_version: r.comparedVersion,
            band: r.band,
            human_decision: r.decision,
          };
        })
      )
    : [];
}

/** The hints about the given files, in the order the files are listed. */
export function rescansFor(
  rescans: readonly FileRescan[],
  fileIds: readonly string[]
): FileRescan[] {
  const order = new Map(fileIds.map((id, i) => [id, i]));
  return rescans
    .filter((r) => order.has(r.fileId))
    .sort(
      (a, b) =>
        order.get(a.fileId)! - order.get(b.fileId)! ||
        (b.comparedVersion ?? 0) - (a.comparedVersion ?? 0)
    );
}
