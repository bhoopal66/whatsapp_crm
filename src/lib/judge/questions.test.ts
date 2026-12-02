import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  DOC_OTHER,
  DOC_UNREADABLE,
  JUDGE_QS_VERSION,
  JUDGE_TRAY_QS_VERSION,
  NO_BANK,
  NONE,
  QUESTION_IDS,
  bankQuestion,
  caseQuestion,
  docTypeQuestion,
  kindQuestion,
  spanQuestion,
  trayWordingFingerprintSource,
  wordingFingerprintSource,
} from './questions';

/**
 * The wording of every question, pinned to its version. When this fails
 * you changed what Jev is asked: bump JUDGE_QS_VERSION (which restarts
 * the evaluation, migration 247 keys precision and demotion on it) and
 * then update both values below together.
 */
const PINNED = {
  version: 'qs-desk-judge-v1',
  sha256: 'f553b36674bf970196926eb74053a499bec95aca7c80374381e888fc79cf0276',
};

/** The tray document's wording (migration 250), pinned the same way. */
const PINNED_TRAY = {
  version: 'qs-desk-tray-v1',
  sha256: '54abc08151fa81cfee255b1f45f68a34c93faec8cf360a8596b73d78ad3289f3',
};

describe('desk judge questions', () => {
  it('a wording change bumps the version', () => {
    const hash = createHash('sha256')
      .update(wordingFingerprintSource())
      .digest('hex');
    expect({ version: JUDGE_QS_VERSION, sha256: hash }).toEqual(PINNED);
  });

  it('a tray wording change bumps the tray version (250)', () => {
    const hash = createHash('sha256')
      .update(trayWordingFingerprintSource())
      .digest('hex');
    expect({ version: JUDGE_TRAY_QS_VERSION, sha256: hash }).toEqual(
      PINNED_TRAY
    );
    expect(JUDGE_TRAY_QS_VERSION).toMatch(/^qs-[a-z0-9-]{1,60}$/);
    expect(JUDGE_TRAY_QS_VERSION).not.toBe(JUDGE_QS_VERSION);
    // the item wording is untouched by the tray's (same questions, other words)
    expect(trayWordingFingerprintSource()).not.toContain(
      'a member of staff uploaded'
    );
    const sql = readFileSync(
      join(process.cwd(), 'supabase/migrations/250_desk_jev_tray.sql'),
      'utf8'
    );
    expect(sql).toContain("'j4_case', t.resolved_case_id::text");
    expect(sql).toContain("v_d := jsonb_build_object('j4_case', 'none')");
  });

  it('the version fits 247 and the ids fit its CHECK', () => {
    expect(JUDGE_QS_VERSION).toMatch(/^qs-[a-z0-9-]{1,60}$/);
    for (const q of QUESTION_IDS)
      expect(q).toMatch(/^j[0-9]{1,2}_[a-z_]{1,40}$/);
    const sql = readFileSync(
      join(process.cwd(), 'supabase/migrations/247_desk_jev_judgments.sql'),
      'utf8'
    );
    expect(sql).toContain(
      "'j1_kind', i.filed_kind, 'j2_bank', v_bank, 'j3_doc_type'"
    );
    expect(sql).toContain("'j4_case', i.filed_case_id::text");
  });

  it('every choice offers a no-match option the code knows', () => {
    const opts = (q: ReturnType<typeof kindQuestion>) =>
      q.type === 'choice' ? Object.keys(q.options) : [];
    expect(opts(kindQuestion())).toContain('not_case_related');
    expect(opts(bankQuestion([{ code: 'RAK', name: 'RAKBANK' }]))).toContain(
      NO_BANK
    );
    const doc = opts(
      docTypeQuestion([{ docKey: 'trade_licence', label: 'Trade licence' }])
    );
    expect(doc).toEqual(['trade_licence', DOC_OTHER, DOC_UNREADABLE]);
    expect(opts(caseQuestion(3))).toEqual(['c1', 'c2', 'c3', NONE]);
    expect(opts(caseQuestion(20))).toHaveLength(7);
    expect(opts(spanQuestion('expiry', ['E1', 'E2']))).toEqual([
      'E1',
      'E2',
      NONE,
    ]);
  });
});
