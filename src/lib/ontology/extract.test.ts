import { describe, expect, it } from 'vitest';

import { extractSchema } from './extract';

const run = (...sql: string[]) =>
  extractSchema(sql.map((s, i) => ({ name: `00${i}_x.sql`, sql: s })));

describe('extractSchema', () => {
  it('reads columns, inline and composite foreign keys', () => {
    const [cases, groups] = run(`
      CREATE TABLE IF NOT EXISTS public.groups (id uuid PRIMARY KEY, account_id uuid);
      CREATE TABLE IF NOT EXISTS public.cases (
        id uuid PRIMARY KEY,
        account_id uuid NOT NULL REFERENCES public.accounts(id),
        group_id uuid NOT NULL, -- the group, REFERENCES nothing here
        amount numeric(18, 2) NULL,
        CONSTRAINT g FOREIGN KEY (group_id, account_id)
          REFERENCES public.groups (id, account_id),
        CONSTRAINT c CHECK (amount >= 0)
      );`);
    expect(groups.name).toBe('groups');
    expect(cases.columns).toEqual([
      { name: 'id', type: 'uuid' },
      { name: 'account_id', type: 'uuid', references: 'accounts.id' },
      { name: 'group_id', type: 'uuid', references: 'groups.id' },
      { name: 'amount', type: 'numeric(18, 2)' },
    ]);
  });

  it('replays ALTER TABLE and DROP TABLE in file order', () => {
    const tables = run(
      `CREATE TABLE t (a text, b text); CREATE TABLE gone (x int);`,
      `ALTER TABLE t ADD COLUMN IF NOT EXISTS c uuid REFERENCES u(id),
         DROP COLUMN IF EXISTS b;
       ALTER TABLE t RENAME COLUMN a TO a2;
       DROP TABLE IF EXISTS gone;`
    );
    expect(tables).toEqual([
      {
        name: 't',
        createdIn: '000_x.sql',
        columns: [
          { name: 'a2', type: 'text' },
          { name: 'c', type: 'uuid', references: 'u.id' },
        ],
      },
    ]);
  });

  it('ignores DDL inside function bodies and keeps non-public schemas', () => {
    const tables = run(`
      CREATE TABLE private.jobs (id int);
      CREATE FUNCTION f() RETURNS void AS $$
      BEGIN CREATE TABLE IF NOT EXISTS ghost (id int); END $$ LANGUAGE plpgsql;`);
    expect(tables.map((t) => [t.schema, t.name])).toEqual([
      ['private', 'jobs'],
    ]);
  });

  it('replays DDL inside DO blocks, but not functions declared in them', () => {
    const [t] = run(
      `CREATE TABLE t (y uuid);`,
      `DO $$ BEGIN
         IF NOT EXISTS (SELECT 1) THEN
           ALTER TABLE t ADD COLUMN x int;
         END IF;
         ALTER TABLE t ADD CONSTRAINT f FOREIGN KEY (y) REFERENCES u(id);
         CREATE FUNCTION g() RETURNS void AS $f$
           BEGIN ALTER TABLE t ADD COLUMN ghost int; END $f$ LANGUAGE plpgsql;
       END $$;`
    );
    expect(t.columns).toEqual([
      { name: 'y', type: 'uuid', references: 'u.id' },
      { name: 'x', type: 'int' },
    ]);
  });

  it('forgets a foreign key whose constraint is dropped', () => {
    const [t] = run(
      `CREATE TABLE t (a uuid REFERENCES u(id), b uuid,
         CONSTRAINT t_b_link FOREIGN KEY (b) REFERENCES v(id));`,
      `ALTER TABLE t DROP CONSTRAINT IF EXISTS t_a_fkey;
       DO $$ BEGIN
         -- a comment inside the block
         ALTER TABLE t DROP CONSTRAINT t_b_link;
       END $$;`
    );
    expect(t.columns).toEqual([
      { name: 'a', type: 'uuid' },
      { name: 'b', type: 'uuid' },
    ]);
  });

  it('falls back to a second key when the first is dropped', () => {
    const [t] = run(
      `CREATE TABLE t (c uuid REFERENCES w(id), account_id uuid);`,
      `ALTER TABLE t ADD CONSTRAINT t_c_acct FOREIGN KEY (c, account_id)
         REFERENCES w2 (id, account_id);
       ALTER TABLE t DROP CONSTRAINT IF EXISTS t_c_fkey;`
    );
    expect(t.columns[0]).toEqual({
      name: 'c',
      type: 'uuid',
      references: 'w2.id',
    });
  });
});
