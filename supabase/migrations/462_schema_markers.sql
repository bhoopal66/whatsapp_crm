-- ============================================================
-- 462: lets the app ask whether this database has every migration.
--
-- Migrations are applied by hand, and the ledger (364) only records what
-- scripts/apply-migrations.sh applied, so nothing could say whether a
-- file had been missed. The app now carries one marker per migration
-- file, an object only that file creates (src/lib/db-schema/markers.ts:
-- a table, else a function no other file creates, else a column no other
-- file adds), and asks:
--
--   schema_markers_present(markers jsonb) -> boolean[]
--     markers: [{"kind": "table" | "function" | "column",
--                "schema": "public", "name": "...", "column": "..."}]
--     one answer per marker, in order. An unknown kind answers false.
--
--   * Reads the catalogue only (pg_class joined to pg_namespace by name,
--     pg_proc, pg_attribute): no table, no customer data, nothing written.
--     It does not use to_regclass: that needs USAGE on the schema, which
--     service_role does not have on private.
--   * Service role only. SECURITY INVOKER: the catalogue is readable by
--     every role, so the function needs no owner's rights.
--   * At most 2,000 markers in one call (22023 otherwise).
--
-- Re-runnable. Settings -> Database and /api/schemaz read it; until this
-- file is applied both report that 462 is missing.
-- ============================================================

CREATE OR REPLACE FUNCTION public.schema_markers_present(markers jsonb)
RETURNS boolean[]
LANGUAGE plpgsql
STABLE
SECURITY INVOKER
SET search_path = pg_catalog
AS $$
DECLARE
  answers boolean[];
BEGIN
  IF markers IS NULL OR jsonb_typeof(markers) <> 'array' THEN
    RAISE EXCEPTION 'markers must be a JSON array' USING ERRCODE = '22023';
  END IF;
  IF jsonb_array_length(markers) > 2000 THEN
    RAISE EXCEPTION 'at most 2000 markers' USING ERRCODE = '22023';
  END IF;

  SELECT coalesce(array_agg(
           CASE m->>'kind'
             WHEN 'table' THEN
               EXISTS (
                 SELECT 1
                 FROM pg_class c
                 JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = m->>'schema' AND c.relname = m->>'name'
                   AND c.relkind IN ('r', 'p', 'v', 'm', 'f'))
             WHEN 'function' THEN EXISTS (
               SELECT 1
               FROM pg_proc p
               JOIN pg_namespace n ON n.oid = p.pronamespace
               WHERE n.nspname = m->>'schema' AND p.proname = m->>'name')
             WHEN 'column' THEN EXISTS (
               SELECT 1
               FROM pg_attribute a
               JOIN pg_class c ON c.oid = a.attrelid
               JOIN pg_namespace n ON n.oid = c.relnamespace
               WHERE n.nspname = m->>'schema' AND c.relname = m->>'name'
                 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
                 AND a.attname = m->>'column'
                 AND a.attnum > 0
                 AND NOT a.attisdropped)
             ELSE false
           END
           ORDER BY t.ord), '{}')
    INTO answers
  FROM jsonb_array_elements(markers) WITH ORDINALITY AS t(m, ord);

  RETURN answers;
END;
$$;

COMMENT ON FUNCTION public.schema_markers_present(jsonb) IS
  'Which of the given objects (table / function / column) exist, in order: the app''s check that every migration was applied. Service role only. Migration 462.';

REVOKE ALL ON FUNCTION public.schema_markers_present(jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.schema_markers_present(jsonb) TO service_role;

NOTIFY pgrst, 'reload schema';
