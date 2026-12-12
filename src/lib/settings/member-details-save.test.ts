import { describe, expect, it } from 'vitest';
import {
  memberNumberFailureKey,
  memberWhatsappProblem,
  planMemberDetailsSave,
  savedMemberNumber,
  type MemberDetailsBaseline,
  type MemberDetailsDraft,
} from './member-details-save';

const BASE: MemberDetailsBaseline = {
  full_name: 'Sara Ali',
  email: 'sara@example.com',
  whatsapp_number: '971501234567',
};

const draft = (d: Partial<MemberDetailsDraft> = {}): MemberDetailsDraft => ({
  full_name: BASE.full_name,
  email: BASE.email,
  whatsapp: '+971 50 123 4567',
  ...d,
});

describe('planMemberDetailsSave: the number', () => {
  it('a formatting-only difference is no change, so nothing is sent', () => {
    for (const whatsapp of [
      '+971 50 123 4567',
      '+971501234567',
      ' +971-50-123-4567 ',
    ]) {
      const plan = planMemberDetailsSave(BASE, draft({ whatsapp }), true);
      expect(plan.numberChanged).toBe(false);
      expect(plan.number).toBeNull();
      expect(plan.patch).toBeNull();
      expect(plan.canSave).toBe(false);
    }
  });

  it('blank with nothing saved is no change', () => {
    const plan = planMemberDetailsSave(
      { ...BASE, whatsapp_number: null },
      draft({ whatsapp: '  ' }),
      true
    );
    expect(plan.numberChanged).toBe(false);
    expect(plan.number).toBeNull();
    expect(plan.canSave).toBe(false);
  });

  it('blank with a number saved sends null (remove)', () => {
    const plan = planMemberDetailsSave(BASE, draft({ whatsapp: '' }), true);
    expect(plan.numberChanged).toBe(true);
    expect(plan.number).toEqual({ phone: null });
    expect(plan.patch).toBeNull();
    expect(plan.problem).toBeNull();
    expect(plan.canSave).toBe(true);
  });

  it('a new valid number sends it normalised', () => {
    const plan = planMemberDetailsSave(
      { ...BASE, whatsapp_number: null },
      draft({ whatsapp: '+971 55 765 4321' }),
      false
    );
    expect(plan.number).toEqual({ phone: '971557654321' });
    expect(plan.canSave).toBe(true);
  });

  it('an invalid number is a problem and nothing is sent', () => {
    const plan = planMemberDetailsSave(
      BASE,
      draft({ full_name: 'Sara A. Ali', whatsapp: '12' }),
      true
    );
    expect(plan.numberChanged).toBe(true);
    expect(plan.number).toBeNull();
    expect(plan.problem).toBe('whatsappInvalid');
    expect(plan.canSave).toBe(false);
    expect(memberWhatsappProblem('12')).toBe('whatsappInvalid');
    expect(memberWhatsappProblem('')).toBeNull();
    expect(memberWhatsappProblem('+971 50 123 4567')).toBeNull();
  });
});

describe('planMemberDetailsSave: name and email', () => {
  it('identity not editable: never a details patch, whatever the fields hold', () => {
    const plan = planMemberDetailsSave(
      BASE,
      draft({
        full_name: 'Someone Else',
        email: 'x@example.com',
        whatsapp: '',
      }),
      false
    );
    expect(plan.nameChanged).toBe(false);
    expect(plan.emailChanged).toBe(false);
    expect(plan.patch).toBeNull();
    expect(plan.number).toEqual({ phone: null });
    expect(plan.canSave).toBe(true);
  });

  it('identity not editable: a refused name does not block the number', () => {
    const plan = planMemberDetailsSave(
      BASE,
      draft({ full_name: '', whatsapp: '' }),
      false
    );
    expect(plan.problem).toBeNull();
    expect(plan.canSave).toBe(true);
  });

  it('sends only the edited field, with what was shown', () => {
    const plan = planMemberDetailsSave(
      BASE,
      draft({ full_name: '  Sara A. Ali ' }),
      true
    );
    expect(plan.patch).toEqual({
      full_name: 'Sara A. Ali',
      expected_full_name: 'Sara Ali',
    });
    expect(plan.number).toBeNull();

    const email = planMemberDetailsSave(
      BASE,
      draft({ email: ' Sara.New@Example.com' }),
      true
    );
    expect(email.patch).toEqual({
      email: 'sara.new@example.com',
      expected_email: 'sara@example.com',
    });
  });

  it('an untouched email that only differs in case is no change', () => {
    const plan = planMemberDetailsSave(
      { ...BASE, email: 'Sara@Example.com' },
      draft({ email: 'Sara@Example.com' }),
      true
    );
    expect(plan.emailChanged).toBe(false);
    expect(plan.canSave).toBe(false);
  });

  it('both changed: a patch and a number', () => {
    const plan = planMemberDetailsSave(
      BASE,
      draft({ full_name: 'Sara A. Ali', whatsapp: '+971 55 765 4321' }),
      true
    );
    expect(plan.patch).not.toBeNull();
    expect(plan.number).toEqual({ phone: '971557654321' });
    expect(plan.canSave).toBe(true);
  });

  it('a refused name blocks the save and is named', () => {
    const plan = planMemberDetailsSave(
      BASE,
      draft({ full_name: ' ', whatsapp: '' }),
      true
    );
    expect(plan.problem).toBe('nameRequired');
    expect(plan.canSave).toBe(false);
  });

  it('after a partial save the moved baseline leaves only the number', () => {
    // The details went through; the number did not. The dialog's
    // baseline is now what was saved, so a retry patches nothing.
    const moved = { ...BASE, full_name: 'Sara A. Ali' };
    const plan = planMemberDetailsSave(
      moved,
      draft({ full_name: 'Sara A. Ali', whatsapp: '' }),
      true
    );
    expect(plan.patch).toBeNull();
    expect(plan.number).toEqual({ phone: null });
  });
});

describe('memberNumberFailureKey', () => {
  it('a 400 is the number itself; otherwise says what was saved', () => {
    expect(memberNumberFailureKey(400, true)).toBe('problem.whatsappInvalid');
    expect(memberNumberFailureKey(400, false)).toBe('problem.whatsappInvalid');
    expect(memberNumberFailureKey(500, true)).toBe('numberFailed');
    expect(memberNumberFailureKey(null, true)).toBe('numberFailed');
    expect(memberNumberFailureKey(403, false)).toBe('numberOnlyFailed');
    expect(memberNumberFailureKey(null, false)).toBe('numberOnlyFailed');
  });
});

describe('savedMemberNumber', () => {
  it("prefers the route's answer, else what was sent, as digits", () => {
    expect(savedMemberNumber({ phone: '971501234567' }, '+971 50')).toBe(
      '971501234567'
    );
    expect(savedMemberNumber({ phone: null }, '+971501234567')).toBeNull();
    expect(savedMemberNumber({}, '+971501234567')).toBe('971501234567');
    expect(savedMemberNumber(null, null)).toBeNull();
  });
});
