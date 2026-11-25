-- 327: automations, flows and quick replies are written by the server.
--
-- The engines and crons run these rows for every workspace with the service
-- role, so a row the routes would refuse is everybody's problem: an admin
-- could make an automation step its own ancestor through their own database
-- session and hang the shared cron. The app already writes all of them on the
-- server after its own checks (src/app/api/automations, flows,
-- quick-replies), so a person's session only reads them. flow_save (300) was
-- the caller's own write: it is SECURITY DEFINER now and asks what RLS asked
-- (an admin of the flow's workspace). tags and contact_tags (retired, 076)
-- are read-only too.
--
-- RESTATES flow_save (300): re-run 327 after 300, and after 017, 016, 018 or
-- any file that grants these tables. Needs 300. Safe to run twice.
-- supabase/ci/verify-server-rows.sql asserts it.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '327 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.flow_save(uuid,jsonb,jsonb,timestamptz)') IS NULL THEN
    RAISE EXCEPTION '327: apply 300_flow_save.sql first';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.flow_save(
  p_flow uuid,
  p_patch jsonb,
  p_nodes jsonb,
  p_expected timestamptz
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_created timestamptz;
  v_version timestamptz;
  v_updated timestamptz;
  v_key text;
BEGIN
  -- NO KEY UPDATE: starting a run (its foreign key) must not wait on a save.
  SELECT f.created_at, coalesce(f.edited_at, f.created_at)
    INTO v_created, v_version
    FROM public.flows f
   WHERE f.id = p_flow AND public.is_account_member(f.account_id, 'admin')
     FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'flow not found' USING ERRCODE = 'no_data_found', HINT = 'FLOW_NOT_FOUND';
  END IF;
  IF p_expected IS NOT NULL AND p_expected <> v_version THEN
    RAISE EXCEPTION 'the flow was saved by somebody else'
      USING ERRCODE = 'check_violation', HINT = 'FLOW_CHANGED', DETAIL = v_version::text;
  END IF;

  -- updated_at is the table's own trigger's.
  UPDATE public.flows f SET
    name = CASE WHEN p_patch ? 'name' THEN p_patch->>'name' ELSE f.name END,
    description = CASE WHEN p_patch ? 'description' THEN p_patch->>'description' ELSE f.description END,
    trigger_type = CASE WHEN p_patch ? 'trigger_type' THEN p_patch->>'trigger_type' ELSE f.trigger_type END,
    trigger_config = CASE WHEN p_patch ? 'trigger_config'
                          THEN NULLIF(p_patch->'trigger_config', 'null'::jsonb) ELSE f.trigger_config END,
    entry_node_id = CASE WHEN p_patch ? 'entry_node_id' THEN p_patch->>'entry_node_id' ELSE f.entry_node_id END,
    fallback_policy = CASE WHEN p_patch ? 'fallback_policy'
                           THEN NULLIF(p_patch->'fallback_policy', 'null'::jsonb) ELSE f.fallback_policy END,
    -- Always later than the version it replaces, whatever the clock does.
    edited_at = greatest(clock_timestamp(), v_version + interval '1 microsecond'),
    edited_by = auth.uid()
  WHERE f.id = p_flow
  RETURNING f.edited_at, f.updated_at INTO v_version, v_updated;

  IF jsonb_typeof(p_nodes) = 'array' THEN
    SELECT n.node_key INTO v_key
      FROM jsonb_to_recordset(p_nodes) AS n(node_key text)
     GROUP BY n.node_key HAVING count(*) > 1 LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION 'two steps have the key "%"', v_key
        USING ERRCODE = 'unique_violation', HINT = 'FLOW_DUPLICATE_KEY', DETAIL = coalesce(v_key, '');
    END IF;

    DELETE FROM public.flow_nodes s
     WHERE s.flow_id = p_flow
       AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(p_nodes) AS n(node_key text)
                        WHERE n.node_key = s.node_key);

    -- created_at is what the editor lists nodes by, so it carries the
    -- order they were sent in (an updated row moves in the heap, which is
    -- what ordered them while all were inserted at once).
    INSERT INTO public.flow_nodes AS s
           (flow_id, node_key, node_type, config, position_x, position_y, created_at)
    SELECT p_flow, n.node->>'node_key', n.node->>'node_type',
           coalesce(NULLIF(n.node->'config', 'null'::jsonb), '{}'::jsonb),
           coalesce((n.node->>'position_x')::integer, 0),
           coalesce((n.node->>'position_y')::integer, 0),
           v_created + n.ord * interval '1 microsecond'
      FROM jsonb_array_elements(p_nodes) WITH ORDINALITY AS n(node, ord)
    ON CONFLICT (flow_id, node_key) DO UPDATE SET
      node_type = EXCLUDED.node_type,
      config = EXCLUDED.config,
      position_x = EXCLUDED.position_x,
      position_y = EXCLUDED.position_y,
      created_at = EXCLUDED.created_at
    WHERE (s.node_type, s.config, s.position_x, s.position_y, s.created_at)
          IS DISTINCT FROM
          (EXCLUDED.node_type, EXCLUDED.config, EXCLUDED.position_x, EXCLUDED.position_y, EXCLUDED.created_at);
  END IF;

  RETURN jsonb_build_object('edited_at', v_version, 'updated_at', v_updated);
END $$;

REVOKE ALL ON FUNCTION public.flow_save(uuid, jsonb, jsonb, timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.flow_save(uuid, jsonb, jsonb, timestamptz) TO authenticated;

REVOKE INSERT, UPDATE, DELETE ON TABLE
  public.automations, public.automation_steps, public.flows, public.flow_nodes,
  public.quick_replies, public.tags, public.contact_tags
  FROM anon, authenticated;

RESET lock_timeout;
