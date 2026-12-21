import { describe, expect, it } from 'vitest';

import {
  nextStepAssignee,
  nextStepNote,
  nextStepSourceRef,
  parseNextStepRequest,
  pickNextStep,
} from './next-step-task';
import type { CallInsights } from './report';

const insights = (nextSteps: CallInsights['nextSteps']): CallInsights => ({
  sentiment: { overall: null, summary: '' },
  keyPhrases: [],
  painPoints: [],
  opportunities: [],
  competitorMentions: [],
  engagement: { level: null, summary: '' },
  nextSteps,
});

describe('pickNextStep', () => {
  const report = insights([
    { owner: 'customer', action: 'Send the licence', when: null },
    { owner: 'us', action: 'Send the fee schedule', when: ' by Thursday ' },
  ]);

  it('takes our step as shown, with its when', () => {
    expect(pickNextStep(report, 1, ' Send the fee schedule')).toEqual({
      ok: true,
      title: 'Send the fee schedule',
      when: 'by Thursday',
    });
  });

  it("refuses the customer's step, a missing one and changed words", () => {
    expect(pickNextStep(report, 0, 'Send the licence')).toEqual({
      ok: false,
      code: 'not_ours',
    });
    expect(pickNextStep(report, 2, 'x')).toEqual({
      ok: false,
      code: 'no_step',
    });
    expect(pickNextStep(report, 1.5, 'x')).toEqual({
      ok: false,
      code: 'no_step',
    });
    expect(pickNextStep(report, 1, 'Call them')).toEqual({
      ok: false,
      code: 'changed',
    });
  });
});

describe('nextStepAssignee', () => {
  it('gives it to the team member on the call when visible, else the caller', () => {
    const visible = new Set(['agent-1']);
    expect(
      nextStepAssignee({ callUserId: 'AGENT-1', callerId: 'lead', visible })
    ).toBe('AGENT-1');
    expect(
      nextStepAssignee({ callUserId: 'agent-2', callerId: 'lead', visible })
    ).toBe('lead');
    expect(
      nextStepAssignee({ callUserId: null, callerId: 'lead', visible })
    ).toBe('lead');
    expect(
      nextStepAssignee({ callUserId: 'lead', callerId: 'lead', visible })
    ).toBe('lead');
  });
});

describe('nextStepNote and parseNextStepRequest', () => {
  it('joins the lines, leaving out an empty when', () => {
    expect(nextStepNote({ from: 'From the call', when: null })).toBe(
      'From the call'
    );
    expect(nextStepNote({ from: 'From', when: 'When: Friday' })).toBe(
      'From\nWhen: Friday'
    );
  });

  it('reads { step, action } and refuses anything else', () => {
    expect(parseNextStepRequest({ step: 2, action: 'Send it' })).toEqual({
      step: 2,
      action: 'Send it',
    });
    for (const bad of [
      null,
      [],
      { step: '2', action: 'x' },
      { step: -1, action: 'x' },
      { step: 51, action: 'x' },
      { step: 1, action: '  ' },
      { step: 1, action: 'x'.repeat(1001) },
    ])
      expect(parseNextStepRequest(bad)).toBeNull();
  });
});

describe('nextStepSourceRef', () => {
  const call = '00000000-0000-4000-8000-000000000001';
  it('names the call and a 16-hex hash of the normalised title', () => {
    expect(nextStepSourceRef(call, 'Call the customer back')).toMatch(
      /^call-step:00000000-0000-4000-8000-000000000001:[0-9a-f]{16}$/
    );
  });
  it('is the same for the same words, different for another call or step', () => {
    const ref = nextStepSourceRef(call, 'Call the customer back');
    expect(nextStepSourceRef(call, '  call the  CUSTOMER back ')).toBe(ref);
    expect(
      nextStepSourceRef(call.replace(/1$/, '2'), 'Call the customer back')
    ).not.toBe(ref);
    expect(nextStepSourceRef(call, 'Send the fee schedule')).not.toBe(ref);
  });
});
