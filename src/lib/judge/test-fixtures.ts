/** Identifiers that must never reach Jev (mask.test.ts, run.test.ts, jev.test.ts). */
export const PII = {
  passport: 'N1234567',
  passportLabelled: 'Passport No: P98765432',
  eid: '784-1985-1234567-1',
  eidPlain: '784198512345671',
  ibanAe: 'AE070331234567890123456',
  ibanSpaced: 'AE07 0331 2345 6789 0123 456',
  ibanGb: 'GB82WEST12345698765432',
  dob: '12/03/1985',
};

export const PII_TEXT = [
  'TRADE LICENCE',
  `Manager passport ${PII.passport}`,
  PII.passportLabelled,
  `Emirates ID ${PII.eid} and ${PII.eidPlain}`,
  `IBAN ${PII.ibanAe} / ${PII.ibanSpaced} / ${PII.ibanGb}`,
  `Date of birth: ${PII.dob}`,
  'DOB 1985-03-12',
  'تاريخ الميلاد: 12/03/1985',
  'Expiry Date: 14/05/2027',
].join('\n');

/** Every masked value, in the forms it may take inside a JSON string. */
export function leaks(payload: string): string[] {
  const needles = [
    PII.passport,
    'P98765432',
    PII.eid,
    PII.eidPlain,
    PII.ibanAe,
    PII.ibanSpaced,
    PII.ibanGb,
    PII.dob,
    '1985-03-12',
    '1234567',
    '0331',
  ];
  return needles.filter((n) => payload.includes(n));
}
