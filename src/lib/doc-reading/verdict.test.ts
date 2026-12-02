import { describe, expect, it } from 'vitest';

import {
  JEV_MIN_P,
  accepted,
  bestPass,
  finalStatus,
  mayEscalate,
  type Pass,
  type PassJudgment,
} from './verdict';
import type { Readability } from '@/lib/typesafe/questions/doc-read';

const j = (readability: Readability, p = 0.9): PassJudgment => ({
  readability,
  p,
  typeIndex: null,
  pType: 0,
});
const pass = (
  judgment: PassJudgment | null,
  over: Partial<Pass> = {}
): Pass => ({
  engine: 'tesseract',
  enhanced: false,
  text: 'some text',
  judgment,
  ...over,
});

describe('accepted', () => {
  it('counts Jev only at or above the threshold', () => {
    expect(JEV_MIN_P).toBe(0.6);
    expect(accepted(j('readable', 0.6))).toBe('readable');
    expect(accepted(j('readable', 0.59))).toBeNull();
    expect(accepted(null)).toBeNull();
  });
});

describe('mayEscalate', () => {
  it('only while every pass was judged and none readable', () => {
    expect(mayEscalate([])).toBe(false);
    expect(mayEscalate([pass(j('partly'))])).toBe(true);
    expect(mayEscalate([pass(j('readable', 0.4))])).toBe(true);
    expect(mayEscalate([pass(j('readable'))])).toBe(false);
    expect(mayEscalate([pass(null)])).toBe(false);
    expect(mayEscalate([pass(j('unreadable')), pass(null)])).toBe(false);
  });
});

describe('bestPass and finalStatus', () => {
  it('keeps the best judged text, the later on a tie', () => {
    const a = pass(j('partly'));
    const b = pass(j('readable'), { engine: 'ai_vision' });
    const c = pass(j('partly'), { engine: 'ai_vision' });
    expect(bestPass([a, b])).toBe(b);
    expect(bestPass([b, a])).toBe(b);
    expect(bestPass([a, c])).toBe(c);
    expect(bestPass([pass(j('readable'), { text: ' ' }), a])).toBe(a);
    expect(bestPass([])).toBeNull();
  });

  it('maps the kept pass to a status', () => {
    const read = pass(j('readable'));
    expect(finalStatus([read], read)).toBe('read');
    const partly = pass(j('partly'));
    expect(finalStatus([partly], partly)).toBe('partly');
    const unsure = pass(j('readable', 0.3));
    expect(finalStatus([unsure], unsure)).toBe('partly');
    const bad = pass(j('unreadable'));
    expect(finalStatus([bad], bad)).toBe('unreadable');
    const none = pass(null);
    expect(finalStatus([none], none)).toBe('unjudged');
    expect(finalStatus([], null)).toBe('unreadable');
  });

  it('never calls an enhanced copy read', () => {
    const e = pass(j('readable'), { enhanced: true });
    expect(finalStatus([pass(j('partly')), e], e)).toBe('needs_check');
    const eBad = pass(j('unreadable'), { enhanced: true });
    expect(finalStatus([eBad], eBad)).toBe('unreadable');
    // Jev judged the original, then failed on the enhanced pass.
    const eUnjudged = pass(null, { enhanced: true });
    const orig = pass(j('unreadable'));
    expect(bestPass([orig, eUnjudged])).toBe(eUnjudged);
    expect(finalStatus([orig, eUnjudged], eUnjudged)).toBe('needs_check');
  });
});
