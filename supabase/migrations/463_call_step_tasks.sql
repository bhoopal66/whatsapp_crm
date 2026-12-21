-- 463: a next step of a call analysis can become a person's task.
--
-- "Create task" under a call analysis (docs/call-transcripts.md) files the
-- step as the person's own task with the reference call-step:<call>:<step>,
-- so 085's UNIQUE (account_id, source, source_ref) holds one task per step of
-- a call, whoever clicks. 332 refuses every reference a signed-in person
-- writes except 251's recycle: ones, so every click was refused. This lets
-- the second prefix through; nothing else in 332's function changes, and who
-- may file a task on which customer is judged as before (tasks_insert,
-- tasks_guard).
--
-- 332 carries the same body, so applying it again does not undo this. Safe to
-- run twice. supabase/ci/verify-session-rows.sql asserts it.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '463 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.session_row_sane()') IS NULL THEN
    RAISE EXCEPTION '463 needs 332 (session_row_sane): apply it first';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.session_row_sane()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE
  v_row jsonb;
  v_bad text;
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  v_row := pg_catalog.to_jsonb(NEW);
  IF pg_catalog.octet_length(v_row::text) > TG_ARGV[0]::integer THEN
    RAISE EXCEPTION 'This is too long to save'
      USING ERRCODE = '22001', HINT = 'ROW_TOO_LARGE';
  END IF;
  SELECT a.attname INTO v_bad
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = TG_RELID AND a.attnum > 0 AND NOT a.attisdropped
     AND pg_catalog.jsonb_typeof(v_row -> a.attname::text) = 'string'
     AND CASE
           WHEN a.atttypid IN ('timestamptz'::regtype, 'timestamp'::regtype, 'date'::regtype)
             THEN (v_row ->> a.attname::text) !~ '^(19|20|21)[0-9]{2}-'
                  OR (v_row ->> a.attname::text) ~ 'BC$'
           WHEN a.atttypid IN ('numeric'::regtype, 'float8'::regtype, 'float4'::regtype)
             THEN true  -- a number is a JSON number; NaN and Infinity are not
           ELSE false
         END
   LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'The value of % cannot be saved', v_bad
      USING ERRCODE = '22008', HINT = 'VALUE_OUT_OF_RANGE';
  END IF;
  IF TG_TABLE_NAME = 'tasks' AND TG_OP = 'INSERT'
     AND (v_row ->> 'source_ref') IS NOT NULL AND (v_row ->> 'source_ref') !~ '^(recycle|call-step):' THEN
    RAISE EXCEPTION 'A task''s reference is the system''s'
      USING ERRCODE = '42501', HINT = 'SYSTEM_REFERENCE';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.session_row_sane() FROM PUBLIC, anon, authenticated;
