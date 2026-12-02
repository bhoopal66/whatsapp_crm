-- ============================================================
-- Migration 389: SECOND BRAIN, superseded items backfill. Items stored
-- before 388 get the slot (subject_key / subject_at) the app now sets
-- when it stores them.
-- ============================================================
--
-- Requires 388 (brain_items.subject_key / subject_at and their CHECKs),
-- on 194 (brain_items), 195 (brain_page_mark_dirty) and 126
-- (bank_workspaces, bank_ws_pins). Refuses, changing nothing, without
-- 388. No earlier file's objects are changed or re-created: the two
-- functions below are new.
--
-- Since 388 a live item with a later subject_at in the same account and
-- slot replaces older ones, but only items stored after 388 have a slot,
-- so old pin versions and stage moves still sit side by side.
-- brain_backfill_subjects() gives them theirs, from how they were
-- written:
--
-- STAGE MOVES: source_kind 'timeline', source_id
--   '<case uuid>:<to stage>:<ISO time>' (lib/brain/sink.ts
--   stageChangedEvent, the only timeline writer; the time is JS
--   toISOString(), e.g. 2026-11-20T08:15:00.000Z), text 'Stage changed
--   ...'. Slot 'stage:<case uuid>'. A stage name may hold ':', so the time
--   is read from the END of the id, by a strict pattern and a guarded
--   cast; an id without a valid time falls back to the item's created_at.
-- PIN VERSIONS: source_kind 'pinned', source_id the bank_ws_pins id.
--   Joined to that pin in the item's account and to its workspace, whose
--   bank_code must be the item's. Slot 'pin:<bank_code>:<kind>' at the
--   pin's created_at. The chunks of one long pin share a source id, so
--   they share the slot and time (equal times never replace each other).
--   A cleared pin (a bare '<kind>:' item) takes the slot like any version:
--   clearing replaces the old text.
--
-- Only live items without a subject are touched (set once; erasure
-- records are left alone). A computed key that fails 388's CHECK pattern
-- is skipped, never an error, and so is an item an active staff mark
-- names as the replacement. The pages of every updated item are marked
-- dirty (195), once per account, so summaries drop replaced items at the
-- next rebuild. Returns the number of items updated.
--
-- PRIVILEGES: executable by nobody (like 195's brain_page_wipe): this
--   file and the verify file call it as superuser.
--
-- Re-runnable: the function is set-once, so a second run updates nothing.
-- ============================================================

-- ---------- 0. Refuse without 388 ----------
-- A plain psql -f keeps going after an error: record the refusal, make
-- the session read-only so nothing after it can apply, then raise.

DO $$
DECLARE
  v_msg text;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_attribute a
                  WHERE a.attrelid = to_regclass('public.brain_items')
                    AND a.attname = 'subject_key' AND NOT a.attisdropped) THEN
    v_msg := 'brain_items.subject_key does not exist: apply 388 first';
  END IF;
  PERFORM set_config('wacrm.m389_refused', coalesce(v_msg, ''), false);
  IF v_msg IS NOT NULL THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF current_setting('wacrm.m389_refused', true) <> '' THEN
    RAISE EXCEPTION '389 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('wacrm.m389_refused')
      USING ERRCODE = 'object_not_in_prerequisite_state', HINT = 'Apply 388_brain_supersedes.sql first.';
  END IF;
END $$;

-- ---------- 1. The trailing time of a stage move's source id ----------

-- Internal: the JS toISOString() time at the end of p_source_id, or NULL.
-- Never raises: the pattern is strict and an impossible date (month 13)
-- is caught.
CREATE OR REPLACE FUNCTION public.brain_backfill_stage_time(p_source_id text)
RETURNS timestamptz
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_iso text := substring(p_source_id FROM ':([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z)$');
BEGIN
  IF v_iso IS NULL THEN
    RETURN NULL;
  END IF;
  RETURN v_iso::timestamptz;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END
$$;

COMMENT ON FUNCTION public.brain_backfill_stage_time(text) IS
  'Internal to brain_backfill_subjects: the ISO time (YYYY-MM-DDTHH:MM:SS.mmmZ) at the end of a stage move''s source id, or NULL when there is none or it is not a real time. Never raises. Executable by nobody. Migration 389.';

-- ---------- 2. The backfill ----------

CREATE OR REPLACE FUNCTION public.brain_backfill_subjects()
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_accts uuid[];
  v_ids   uuid[];
  r       record;
BEGIN
  WITH cand AS (
    -- Stage moves: '<case>:<to stage>:<ISO time>' of the item's own case.
    SELECT i.item_id,
           'stage:' || i.case_id::text AS k,
           coalesce(public.brain_backfill_stage_time(i.source_id), i.created_at) AS at
      FROM public.brain_items i
     WHERE i.subject_key IS NULL AND i.deleted_at IS NULL
       AND i.source_kind = 'timeline'
       AND i.case_id IS NOT NULL
       AND left(i.source_id, 37) = i.case_id::text || ':'
       AND i.text LIKE 'Stage changed%'
    UNION ALL
    -- Pin versions: the pin of that id in the item's account, of the
    -- item's bank. The CASE keeps the cast off ids that are not numbers;
    -- no leading zero, so '04' is not taken for pin 4 (ids are written
    -- as the bigint's own text).
    SELECT i.item_id,
           'pin:' || w.bank_code || ':' || p.kind,
           p.created_at
      FROM public.brain_items i
      JOIN public.bank_ws_pins p
        ON p.id = CASE WHEN i.source_id ~ '^[1-9][0-9]{0,17}$' THEN i.source_id::bigint END
       AND p.account_id = i.account_id
      JOIN public.bank_workspaces w
        ON w.id = p.bank_ws_id AND w.account_id = i.account_id
     WHERE i.subject_key IS NULL AND i.deleted_at IS NULL
       AND i.source_kind = 'pinned'
       AND i.bank_code = w.bank_code
  ),
  upd AS (
    UPDATE public.brain_items i
       SET subject_key = c.k, subject_at = c.at
      FROM cand c
     WHERE i.item_id = c.item_id
       AND i.subject_key IS NULL AND i.deleted_at IS NULL
       -- 388's CHECK pattern: a key it would refuse is skipped.
       -- An item a staff mark names as the replacement is skipped: once
       -- slotted, an older time could put it behind the very item that
       -- was marked replaced by it, and neither would read as current.
       -- Possible only when marks were made between 388 and 389.
       AND NOT EXISTS (SELECT 1 FROM public.brain_item_replacements m
                        WHERE m.new_item_id = i.item_id AND m.undone_at IS NULL)
       AND c.k ~ '^(stage:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|pin:[^:[:space:]]{1,64}:[a-z_]{1,40})$'
    RETURNING i.account_id, i.item_id
  )
  SELECT coalesce(array_agg(u.account_id), '{}'), coalesce(array_agg(u.item_id), '{}')
    INTO v_accts, v_ids
    FROM upd u;

  FOR r IN
    SELECT x.acct, array_agg(x.id) AS ids
      FROM unnest(v_accts, v_ids) AS x(acct, id)
     GROUP BY x.acct
  LOOP
    PERFORM public.brain_page_mark_dirty(r.acct, r.ids);
  END LOOP;

  RETURN cardinality(v_ids);
END
$$;

COMMENT ON FUNCTION public.brain_backfill_subjects() IS
  'Gives live brain items stored before 388 their slot: stage moves (timeline, ''<case>:<stage>:<ISO time>'', ''Stage changed ...'') stage:<case> at the id''s trailing time, else created_at; pin versions (pinned, source id = a bank_ws_pins id of the item''s account and bank) pin:<bank>:<kind> at the pin''s created_at. Set once; skips keys 388''s CHECK refuses; marks the updated items'' pages dirty once per account. Returns rows updated. Executable by nobody. Migration 389.';

-- ---------- 3. Privileges ----------

REVOKE ALL ON FUNCTION
  public.brain_backfill_stage_time(text),
  public.brain_backfill_subjects()
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------- 4. Run it ----------

SELECT public.brain_backfill_subjects();
