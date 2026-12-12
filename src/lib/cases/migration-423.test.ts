import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// 423's FUNCTION_OWNER refusal checks the owner of every function the
// file replaces, from a list written in private.case_funded_refusals. A
// function missing from it is replaced without the check, and an owner
// the applying role cannot act as stops 423 half-applied (seen on a
// production copy).
const sql = readFileSync(
  join(process.cwd(), 'supabase/migrations/423_case_funded_unfunded.sql'),
  'utf8'
);

// The argument list of a CREATE statement, as regprocedure text: input
// argument types only, names and defaults dropped.
function signature(name: string, args: string): string {
  const types = args
    .split(',')
    .map((a) => a.trim())
    .filter((a) => a !== '' && !/^OUT\s/i.test(a))
    .map((a) =>
      a
        .replace(/\s+DEFAULT\s[\s\S]*$/i, '')
        .replace(/^(IN\s+)?\w+\s+/i, '')
        .trim()
    );
  return `${name}(${types.join(',')})`;
}

function created(): string[] {
  return [
    ...sql.matchAll(
      /CREATE OR REPLACE FUNCTION ((?:public|private)\.\w+)\(([^)]*)\)/g
    ),
  ].map((m) => signature(m[1]!, m[2]!));
}

function ownerArmList(): string[] {
  const m = /v_functions constant text\[\] := ARRAY\[([\s\S]*?)\];/.exec(sql);
  expect(m).not.toBeNull();
  return [...m![1]!.matchAll(/'([^']+)'/g)].map((x) => x[1]!);
}

describe('423 FUNCTION_OWNER list', () => {
  it('names every function the file creates or replaces', () => {
    const fromFile = created();
    expect(fromFile.length).toBeGreaterThan(0);
    expect([...ownerArmList()].sort()).toEqual([...fromFile].sort());
  });

  it('reads the signatures as regprocedure does', () => {
    expect(
      signature(
        'public.case_set_stage',
        'p_case uuid, p_actor uuid, p_to_stage text, p_outcome text DEFAULT NULL::text, p_claim boolean DEFAULT true'
      )
    ).toBe('public.case_set_stage(uuid,uuid,text,text,boolean)');
    expect(
      signature(
        'public.case_final_result_for_status',
        'p text, OUT stage text, OUT outcome text'
      )
    ).toBe('public.case_final_result_for_status(text)');
  });
});
