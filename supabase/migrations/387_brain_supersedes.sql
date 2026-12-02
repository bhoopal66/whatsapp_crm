-- ============================================================
-- Migration 387: SECOND BRAIN, superseded items. A newer fact about the
-- same thing replaces the older one, worked out at read time.
-- ============================================================
--
-- On top of migrations 194 (brain_items, brain_item_upsert,
-- brain_item_visible, brain_contact_marked, brain_actor_role,
-- brain_search_candidates) and 195 (brain_page_mark_dirty). Neither
-- file's objects are changed or re-created here: every function below is
-- new, so re-running 194 or 195 cannot undo this file and this file
-- cannot undo them.
--
-- Before this, brain_items was append-only and search ranked only by
-- match, so stale facts competed with current ones: every bank pin edit
-- is a new pin version (new id, new item), every stage move a new
-- timeline item.
--
-- SLOTS (brain_items.subject_key / subject_at): an item may state the
--   current value of a subject: 'stage:<case uuid>' (a timeline item of
--   that case) or 'pin:<bank_code>:<kind>' (a pinned item of that bank).
--   subject_at is when the value took effect. A live item in the same
--   account and slot with a later subject_at replaces it. Nothing is
--   stored about the replacement: it is derived on every read, so
--   forgetting the newest item makes the previous one current again and
--   the order items were inserted in does not matter. The subject is set
--   once (brain_item_upsert_subject); an item that already has one keeps
--   it, so a re-ingest can never move an item to another slot or time.
-- STAFF MARKS (brain_item_replacements): a person who can read an item
--   (any role brain_actor_role names: agent and above) may mark it
--   replaced, optionally by another item they can read
--   (brain_item_mark_replaced). One active mark per item; a new mark undoes
--   the old one (kept, with undone_by / undone_at), so only those who may
--   undo it (below) may re-mark a marked item. An item already replaced
--   in its slot cannot be marked (ALREADY_REPLACED). The marker, or an
--   admin / super_admin, may undo a mark (brain_item_unmark_replaced).
--   Every change marks the pages of both items dirty (195).
--   brain_items_mark_state tells a reader, per item they can read, whether
--   it carries an active staff mark and whether they may undo it (the
--   /brain "Undo" button), with the same read and undo tests; never while
--   the item is replaced in its slot, which no undo can change.
-- REPLACED STATE (brain_items_replaced_state): per live item, when it
--   was replaced (the earliest later slot entry, or the mark) and by what
--   (the slot's current item, else the mark's live target). One hop: no
--   chain is followed. No visibility filter: callers filter replaced_by
--   by what the reader may see.
-- SEARCH v2 (brain_search_candidates_v2): 194's candidates, unchanged in
--   rows and order, plus each hit's replaced state, where replaced_by is
--   kept only when the reader can see that item (otherwise the reader is
--   told the hit was replaced, never by what); and, for each hit replaced
--   by a visible item that is not itself a hit, that item's row
--   (pulled_for = the hit), so the current version is offered even when
--   its words do not match the query. The pull follows the chain up to 5
--   hops while each next link is visible, so a version replaced in its
--   slot and then marked replaced still leads to the current one. 194's
--   v1 is left as it is.
-- PRIVILEGES: RLS forced, no policies, every table privilege revoked;
--   SECURITY DEFINER functions executable by service_role only.
--
-- Refusals (hint): SUBJECT_INVALID, NOT_ALLOWED, ITEM_NOT_FOUND,
--   SCOPE_INVALID, TARGET_REPLACED, ALREADY_REPLACED (plus
--   brain_item_upsert's own).
--
-- Re-runnable: every statement is guarded.
-- ============================================================

-- ---------- 1. Slots on brain_items ----------

ALTER TABLE public.brain_items
  ADD COLUMN IF NOT EXISTS subject_key text NULL,
  ADD COLUMN IF NOT EXISTS subject_at  timestamptz NULL;

-- PG has no ADD CONSTRAINT IF NOT EXISTS: look each one up by name.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.brain_items'::regclass AND conname = 'brain_items_subject_key_check') THEN
    ALTER TABLE public.brain_items ADD CONSTRAINT brain_items_subject_key_check CHECK (
      subject_key IS NULL
      OR subject_key ~ '^(stage:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|pin:[^:[:space:]]{1,64}:[a-z_]{1,40})$');
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.brain_items'::regclass AND conname = 'brain_items_subject_pair') THEN
    ALTER TABLE public.brain_items ADD CONSTRAINT brain_items_subject_pair CHECK (
      (subject_key IS NULL) = (subject_at IS NULL));
  END IF;
END
$$;

-- The slot lookups: the later entries of a slot and its current item.
CREATE INDEX IF NOT EXISTS brain_items_subject_idx
  ON public.brain_items (account_id, subject_key, subject_at DESC, item_id)
  WHERE subject_key IS NOT NULL AND deleted_at IS NULL;

COMMENT ON COLUMN public.brain_items.subject_key IS
  'The slot this item states the current value of: stage:<case uuid> (timeline) or pin:<bank_code>:<kind> (pinned). A live item of the same slot with a later subject_at replaces it, at read time. Set once by brain_item_upsert_subject. Migration 387.';
COMMENT ON COLUMN public.brain_items.subject_at IS
  'When this item''s slot value took effect; set with subject_key, never alone. Migration 387.';

-- ---------- 2. Staff marks ----------

CREATE TABLE IF NOT EXISTS public.brain_item_replacements (
  replacement_id uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id     uuid        NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  old_item_id    uuid        NOT NULL REFERENCES public.brain_items (item_id) ON DELETE CASCADE,
  new_item_id    uuid        NULL REFERENCES public.brain_items (item_id) ON DELETE CASCADE,
  marked_by      uuid        NOT NULL,
  marked_at      timestamptz NOT NULL DEFAULT now(),
  undone_by      uuid        NULL,
  undone_at      timestamptz NULL,
  CONSTRAINT brain_item_replacements_not_self CHECK (new_item_id IS NULL OR new_item_id <> old_item_id),
  CONSTRAINT brain_item_replacements_undone_pair CHECK ((undone_at IS NULL) = (undone_by IS NULL))
);
-- One active mark per item: a re-mark undoes the old row first.
CREATE UNIQUE INDEX IF NOT EXISTS brain_item_replacements_active_key
  ON public.brain_item_replacements (old_item_id) WHERE undone_at IS NULL;
-- new_item_id's ON DELETE CASCADE scans by it.
CREATE INDEX IF NOT EXISTS brain_item_replacements_new_idx
  ON public.brain_item_replacements (new_item_id) WHERE new_item_id IS NOT NULL;

COMMENT ON TABLE public.brain_item_replacements IS
  'Second brain: staff marks that an item is replaced (optionally by another item). At most one active (undone_at NULL) mark per item; undone marks are kept with who undid them. Ids and actors only, no text. Written only through brain_item_mark_replaced / brain_item_unmark_replaced. Migration 387.';

ALTER TABLE public.brain_item_replacements ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.brain_item_replacements FORCE ROW LEVEL SECURITY;

-- ---------- 3. Writes ----------

-- brain_item_upsert plus a slot. 194's upsert is called, never restated:
-- one body per function, so re-running 194 cannot undo this file.
CREATE OR REPLACE FUNCTION public.brain_item_upsert_subject(p_account uuid, p_source_kind text, p_source_id text,
  p_case uuid, p_contact uuid, p_bank_code text, p_text text, p_ai_generated boolean, p_restricted_role text,
  p_created_by uuid, p_system_label text, p_subject_key text, p_subject_at timestamptz)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF p_subject_key IS NULL AND p_subject_at IS NULL THEN
    RETURN public.brain_item_upsert(p_account, p_source_kind, p_source_id, p_case, p_contact, p_bank_code,
                                    p_text, p_ai_generated, p_restricted_role, p_created_by, p_system_label);
  END IF;
  IF (p_subject_key IS NULL) <> (p_subject_at IS NULL)
     OR p_subject_key !~ '^(stage:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|pin:[^:[:space:]]{1,64}:[a-z_]{1,40})$' THEN
    RAISE EXCEPTION 'brain_item_upsert_subject: subject key and time go together, in a known shape'
      USING ERRCODE = 'invalid_parameter_value', HINT = 'SUBJECT_INVALID';
  END IF;
  -- A slot only holds items about its own subject: a stage slot the
  -- timeline items of its case, a pin slot the pinned items of its bank.
  -- Otherwise one case's (or bank's) item could replace another's.
  IF p_subject_key LIKE 'stage:%' THEN
    IF p_source_kind IS DISTINCT FROM 'timeline' OR p_case IS NULL
       OR substr(p_subject_key, 7) <> p_case::text THEN
      RAISE EXCEPTION 'brain_item_upsert_subject: a stage slot takes the timeline items of its case'
        USING ERRCODE = 'invalid_parameter_value', HINT = 'SUBJECT_INVALID';
    END IF;
  ELSIF p_source_kind IS DISTINCT FROM 'pinned' OR p_bank_code IS NULL
        OR split_part(p_subject_key, ':', 2) <> p_bank_code THEN
    RAISE EXCEPTION 'brain_item_upsert_subject: a pin slot takes the pinned items of its bank'
      USING ERRCODE = 'invalid_parameter_value', HINT = 'SUBJECT_INVALID';
  END IF;
  v_id := public.brain_item_upsert(p_account, p_source_kind, p_source_id, p_case, p_contact, p_bank_code,
                                   p_text, p_ai_generated, p_restricted_role, p_created_by, p_system_label);
  IF v_id IS NOT NULL THEN
    -- Set once: a re-ingest of the same chunk returns the same id and must
    -- not move it to another slot or time.
    UPDATE public.brain_items i
       SET subject_key = p_subject_key, subject_at = p_subject_at
     WHERE i.item_id = v_id AND i.account_id = p_account AND i.subject_key IS NULL;
  END IF;
  RETURN v_id;
END
$$;

COMMENT ON FUNCTION public.brain_item_upsert_subject(uuid, text, text, uuid, uuid, text, text, boolean, text, uuid, text, text, timestamptz) IS
  'brain_item_upsert plus a slot (subject_key, subject_at), set once. No subject: exactly brain_item_upsert. SUBJECT_INVALID for half a subject, an unknown shape, a stage slot not of the item''s case (timeline) or a pin slot not of its bank (pinned). Migration 387.';

-- ---------- 4. Replaced state ----------

-- Internal: no visibility filter. replaced_by may name an item the reader
-- cannot see; every caller must drop it (keep replaced_at) unless the
-- reader can read that item, as brain_search_candidates_v2 does.
CREATE OR REPLACE FUNCTION public.brain_items_replaced_state(p_account uuid, p_item_ids uuid[])
RETURNS TABLE (item_id uuid, replaced_at timestamptz, replaced_by uuid)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH it AS (
    SELECT i.item_id, i.subject_key, i.subject_at
      FROM public.brain_items i
     WHERE i.account_id = p_account
       AND i.deleted_at IS NULL
       AND i.item_id = ANY (coalesce(p_item_ids, '{}'))
  ),
  -- Slot: replaced from the first later entry; the replacement is the
  -- slot's current entry (latest subject_at, then smallest id), so a
  -- forgotten newest entry hands the slot back to the one before it.
  slot AS (
    SELECT it.item_id,
           (SELECT min(l.subject_at) FROM public.brain_items l
             WHERE l.account_id = p_account AND l.subject_key = it.subject_key
               AND l.deleted_at IS NULL AND l.subject_at > it.subject_at) AS at,
           (SELECT c.item_id FROM public.brain_items c
             WHERE c.account_id = p_account AND c.subject_key = it.subject_key AND c.deleted_at IS NULL
             ORDER BY c.subject_at DESC, c.item_id
             LIMIT 1) AS cur
      FROM it
     WHERE it.subject_key IS NOT NULL
  ),
  -- Staff: the active mark; its target only while that item is live.
  staff AS (
    SELECT r.old_item_id AS item_id, r.marked_at AS at, n.item_id AS new_id
      FROM public.brain_item_replacements r
      JOIN it ON it.item_id = r.old_item_id
      LEFT JOIN public.brain_items n
        ON n.item_id = r.new_item_id AND n.account_id = p_account AND n.deleted_at IS NULL
     WHERE r.account_id = p_account AND r.undone_at IS NULL
  )
  SELECT it.item_id,
         least(s.at, m.at),
         CASE WHEN s.at IS NOT NULL THEN s.cur ELSE m.new_id END
    FROM it
    LEFT JOIN slot s ON s.item_id = it.item_id
    LEFT JOIN staff m ON m.item_id = it.item_id
   WHERE s.at IS NOT NULL OR m.item_id IS NOT NULL
$$;

COMMENT ON FUNCTION public.brain_items_replaced_state(uuid, uuid[]) IS
  'For the given live items of an account that are replaced: when (the earliest later entry of the item''s slot, or the active staff mark, whichever is first) and by what (the slot''s current item, else the mark''s live target). One hop. No visibility filter: callers must drop replaced_by the reader cannot see. Migration 387.';

-- ---------- 5. Staff marks: mark and undo ----------

CREATE OR REPLACE FUNCTION public.brain_item_mark_replaced(p_actor uuid, p_account uuid, p_old uuid, p_new uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role   text := public.brain_actor_role(p_account, p_actor);
  v_ok     boolean;
  v_active uuid;
  v_target uuid;
  v_by     uuid;
BEGIN
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'brain_item_mark_replaced: % may not mark items of %', p_actor, p_account
      USING ERRCODE = 'insufficient_privilege', HINT = 'NOT_ALLOWED';
  END IF;
  -- Both items are locked, in item_id order (no deadlock between two
  -- marks), before anything is checked: a forget waits, two marks of one
  -- item queue instead of one failing on the active-mark index, and two
  -- crossed marks (A by B, B by A) queue too, so under READ COMMITTED the
  -- later one's TARGET_REPLACED check below sees the earlier one's
  -- committed mark instead of both passing and closing a loop.
  PERFORM 1
     FROM public.brain_items i
    WHERE i.item_id IN (p_old, p_new) AND i.account_id = p_account AND i.deleted_at IS NULL
    ORDER BY i.item_id
      FOR UPDATE;
  -- Missing, forgotten, unreadable and marked-contact items all read as
  -- ITEM_NOT_FOUND, so a refusal says nothing about an item the actor
  -- cannot see. Read after the lock, so deleted_at is current.
  SELECT public.brain_item_visible(p_account, i.case_id, i.created_by, i.restricted_role, p_actor)
         AND NOT public.brain_contact_marked(p_account, i.contact_id)
    INTO v_ok
    FROM public.brain_items i
   WHERE i.item_id = p_old AND i.account_id = p_account AND i.deleted_at IS NULL;
  IF NOT coalesce(v_ok, false) THEN
    RAISE EXCEPTION 'brain_item_mark_replaced: item % not found', p_old
      USING ERRCODE = 'no_data_found', HINT = 'ITEM_NOT_FOUND';
  END IF;
  -- A later live entry of its slot already replaces it, for good: a mark
  -- could add nothing but an Undo that changes nothing.
  IF EXISTS (SELECT 1
               FROM public.brain_items o
               JOIN public.brain_items l
                 ON l.account_id = o.account_id AND l.subject_key = o.subject_key
                AND l.deleted_at IS NULL AND l.subject_at > o.subject_at
              WHERE o.item_id = p_old AND o.account_id = p_account) THEN
    RAISE EXCEPTION 'brain_item_mark_replaced: item % is already replaced in its slot', p_old
      USING ERRCODE = 'invalid_parameter_value', HINT = 'ALREADY_REPLACED';
  END IF;
  IF p_new = p_old THEN
    RAISE EXCEPTION 'brain_item_mark_replaced: an item cannot replace itself'
      USING ERRCODE = 'invalid_parameter_value', HINT = 'SCOPE_INVALID';
  END IF;
  IF p_new IS NOT NULL THEN
    v_ok := NULL;
    SELECT public.brain_item_visible(p_account, i.case_id, i.created_by, i.restricted_role, p_actor)
           AND NOT public.brain_contact_marked(p_account, i.contact_id)
      INTO v_ok
      FROM public.brain_items i
     WHERE i.item_id = p_new AND i.account_id = p_account AND i.deleted_at IS NULL;
    IF NOT coalesce(v_ok, false) THEN
      RAISE EXCEPTION 'brain_item_mark_replaced: item % not found', p_new
        USING ERRCODE = 'no_data_found', HINT = 'ITEM_NOT_FOUND';
    END IF;
    -- Pointing at an item that is itself replaced would offer a stale
    -- fact as the current one (and could close a loop).
    IF EXISTS (SELECT 1 FROM public.brain_items_replaced_state(p_account, ARRAY[p_new])) THEN
      RAISE EXCEPTION 'brain_item_mark_replaced: item % is itself replaced', p_new
        USING ERRCODE = 'invalid_parameter_value', HINT = 'TARGET_REPLACED';
    END IF;
  END IF;
  SELECT r.replacement_id, r.new_item_id, r.marked_by INTO v_active, v_target, v_by
    FROM public.brain_item_replacements r
   WHERE r.old_item_id = p_old AND r.account_id = p_account AND r.undone_at IS NULL;
  IF v_active IS NOT NULL THEN
    -- A re-mark undoes the active mark, so it takes the undo rule
    -- (brain_item_unmark_replaced): otherwise anyone who reads the item
    -- could re-mark another person's mark and then undo their own.
    IF v_by IS DISTINCT FROM p_actor AND v_role NOT IN ('admin', 'super_admin') THEN
      RAISE EXCEPTION 'brain_item_mark_replaced: % may not change another person''s mark', p_actor
        USING ERRCODE = 'insufficient_privilege', HINT = 'NOT_ALLOWED';
    END IF;
    IF v_target IS NOT DISTINCT FROM p_new THEN
      RETURN false;   -- already marked so: nothing changes
    END IF;
    -- A re-mark keeps the old row as history, undone by this actor. Only
    -- while it is still active: an undo that committed meanwhile keeps its
    -- own undone_by / undone_at, and the new mark is inserted all the same
    -- (the active-mark index still allows one active row).
    UPDATE public.brain_item_replacements r
       SET undone_at = now(), undone_by = p_actor
     WHERE r.replacement_id = v_active AND r.undone_at IS NULL;
  END IF;
  INSERT INTO public.brain_item_replacements (account_id, old_item_id, new_item_id, marked_by)
  VALUES (p_account, p_old, p_new, p_actor);
  PERFORM public.brain_page_mark_dirty(p_account, array_remove(ARRAY[p_old, p_new], NULL));
  RETURN true;
END
$$;

COMMENT ON FUNCTION public.brain_item_mark_replaced(uuid, uuid, uuid, uuid) IS
  'Marks an item replaced, optionally by another item (NULL = replaced by nothing stored). Any brain role who can read both items; an item already replaced in its slot is refused; a re-mark undoes the previous mark, so only its marker or an admin / super_admin may re-mark; false when the same mark is already active. Marks both items'' pages dirty. Refusals: NOT_ALLOWED, ITEM_NOT_FOUND, SCOPE_INVALID, TARGET_REPLACED, ALREADY_REPLACED. Migration 387.';

CREATE OR REPLACE FUNCTION public.brain_item_unmark_replaced(p_actor uuid, p_account uuid, p_old uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_role   text := public.brain_actor_role(p_account, p_actor);
  v_ok     boolean;
  v_active uuid;
  v_by     uuid;
  v_target uuid;
BEGIN
  -- Someone with no brain role in the account (a stranger, viewer, guest
  -- or deactivated marker) is refused before anything about the item is
  -- read, so the answer never tells them whether a mark exists.
  IF v_role IS NULL THEN
    RAISE EXCEPTION 'brain_item_unmark_replaced: % may not undo marks of %', p_actor, p_account
      USING ERRCODE = 'insufficient_privilege', HINT = 'NOT_ALLOWED';
  END IF;
  -- The same read test as a mark: an item the actor cannot read (missing,
  -- forgotten, unreadable, marked contact) is ITEM_NOT_FOUND whether or
  -- not it carries a mark, so the answer says nothing about it.
  SELECT public.brain_item_visible(p_account, i.case_id, i.created_by, i.restricted_role, p_actor)
         AND NOT public.brain_contact_marked(p_account, i.contact_id)
    INTO v_ok
    FROM public.brain_items i
   WHERE i.item_id = p_old AND i.account_id = p_account AND i.deleted_at IS NULL;
  IF NOT coalesce(v_ok, false) THEN
    RAISE EXCEPTION 'brain_item_unmark_replaced: item % not found', p_old
      USING ERRCODE = 'no_data_found', HINT = 'ITEM_NOT_FOUND';
  END IF;
  SELECT r.replacement_id, r.marked_by, r.new_item_id INTO v_active, v_by, v_target
    FROM public.brain_item_replacements r
   WHERE r.old_item_id = p_old AND r.account_id = p_account AND r.undone_at IS NULL
   FOR UPDATE;
  IF v_active IS NULL THEN
    RETURN false;
  END IF;
  IF v_by IS DISTINCT FROM p_actor AND v_role NOT IN ('admin', 'super_admin') THEN
    RAISE EXCEPTION 'brain_item_unmark_replaced: % may not undo another person''s mark', p_actor
      USING ERRCODE = 'insufficient_privilege', HINT = 'NOT_ALLOWED';
  END IF;
  UPDATE public.brain_item_replacements r
     SET undone_at = now(), undone_by = p_actor
   WHERE r.replacement_id = v_active;
  PERFORM public.brain_page_mark_dirty(p_account, array_remove(ARRAY[p_old, v_target], NULL));
  RETURN true;
END
$$;

COMMENT ON FUNCTION public.brain_item_unmark_replaced(uuid, uuid, uuid) IS
  'Undoes the active replaced mark of an item (kept, with undone_by / undone_at): its marker, or an admin / super_admin, who can read the item; false when there is none. Marks both items'' pages dirty. Refusals: NOT_ALLOWED, ITEM_NOT_FOUND (an item the actor cannot read, marked or not). Migration 387.';

-- Per given item the actor can read (the read test of a mark: live,
-- brain_item_visible, contact not marked): whether an active staff mark
-- is on it, and whether the actor may undo it (the marker, or an admin /
-- super_admin, as brain_item_unmark_replaced decides, and the item is not
-- replaced in its slot, which an undo would leave as it is). Items the actor
-- cannot read get no row, so the answer says nothing about them; a caller
-- with no brain role gets no rows at all.
CREATE OR REPLACE FUNCTION public.brain_items_mark_state(p_actor uuid, p_account uuid, p_item_ids uuid[])
RETURNS TABLE (item_id uuid, marked boolean, can_undo boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH a AS (SELECT public.brain_actor_role(p_account, p_actor) AS role),
  it AS (
    SELECT i.item_id,
           EXISTS (SELECT 1 FROM public.brain_items l
                    WHERE l.account_id = p_account AND l.subject_key = i.subject_key
                      AND l.deleted_at IS NULL AND l.subject_at > i.subject_at) AS slot_replaced
      FROM public.brain_items i CROSS JOIN a
     WHERE a.role IS NOT NULL
       AND i.account_id = p_account
       AND i.deleted_at IS NULL
       AND i.item_id = ANY (coalesce(p_item_ids, '{}'))
       AND public.brain_item_visible(p_account, i.case_id, i.created_by, i.restricted_role, p_actor)
       AND NOT public.brain_contact_marked(p_account, i.contact_id)
  )
  SELECT it.item_id,
         r.replacement_id IS NOT NULL,
         r.replacement_id IS NOT NULL
           AND NOT it.slot_replaced
           AND (r.marked_by = p_actor OR (SELECT a.role FROM a) IN ('admin', 'super_admin'))
    FROM it
    LEFT JOIN public.brain_item_replacements r
      ON r.old_item_id = it.item_id AND r.account_id = p_account AND r.undone_at IS NULL
$$;

COMMENT ON FUNCTION public.brain_items_mark_state(uuid, uuid, uuid[]) IS
  'For each given live item the actor can read (the read test of brain_item_mark_replaced): marked = an active staff mark is on it; can_undo = marked, not replaced in its slot (the item would stay replaced, so Undo is not offered; brain_item_unmark_replaced itself still allows it) and the actor is its marker or an admin / super_admin (brain_item_unmark_replaced''s rule). No row for an item the actor cannot read; no rows for an actor with no brain role. Migration 387.';

-- ---------- 6. Search candidates v2 ----------

-- 194's brain_search_candidates, body copied (it stays as it is), plus
-- the replaced state of every hit and the pull-in of current versions.
-- The role-visible, unmarked, live items of the account (optionally of
-- one case / contact / bank), scored by cosine similarity of their
-- p_model embedding to p_qvec and by keyword rank (ts_rank, normalised
-- to [0,1)). Hits are the union of the top p_limit by cosine and the top
-- p_limit by keyword rank (rank > 0), exactly v1's rows; the caller
-- blends them. Then one row per item of a hit's visible replacement
-- chain (up to 5 hops) that is not itself a hit (pulled_for = the hit;
-- the lowest hit id when several pull the same item), after the hits.
CREATE OR REPLACE FUNCTION public.brain_search_candidates_v2(p_actor uuid, p_account uuid, p_query text,
  p_qvec real[], p_model text, p_case uuid, p_contact uuid, p_bank_code text, p_limit integer)
RETURNS TABLE (item_id uuid, source_kind text, source_id text, case_id uuid, contact_id uuid, bank_code text,
               text text, ai_generated boolean, created_at timestamptz, cosine double precision,
               kw_rank double precision, replaced_at timestamptz, replaced_by uuid, pulled_for uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
-- A generic plan guesses one candidate row and nested-loops every item
-- against every case (5 s on 20k items); planned with the real account
-- and filters it hashes.
SET plan_cache_mode = force_custom_plan
AS $$
#variable_conflict use_column
DECLARE
  -- Set-based on purpose: brain_item_visible / brain_contact_marked per
  -- item meant a case_role lookup and two EXISTS for every live item of
  -- the account. Same rule, worked out once per actor and once per case.
  -- An owner / admin reads every case of the account (case_role gives
  -- them super_admin / admin there, 161; the composite FK keeps a case
  -- item's case in the item's account).
  v_role text := public.brain_actor_role(p_account, p_actor);
  v_all boolean := v_role IN ('admin', 'super_admin');
BEGIN
  IF v_role IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
  WITH a AS (SELECT v_role AS role),
  q AS (SELECT CASE WHEN p_query IS NULL OR p_query ~ '^[[:space:]]*$' THEN NULL::tsquery
                    ELSE websearch_to_tsquery('simple', p_query) END AS tsq),
  cand AS MATERIALIZED (
    SELECT i.* FROM public.brain_items i
     WHERE i.account_id = p_account
       AND i.deleted_at IS NULL
       AND (p_case IS NULL OR i.case_id = p_case)
       AND (p_contact IS NULL OR i.contact_id = p_contact)
       AND (p_bank_code IS NULL OR i.bank_code = p_bank_code)
  ),
  -- case_can_read is case_rule_can_read(case_role(...)) (122): one
  -- case_role call per case serves both.
  case_access AS MATERIALIZED (
    SELECT r.case_id, coalesce(public.case_rule_can_read(r.case_role), false) AS can_read, r.case_role
      FROM (SELECT d.case_id, public.case_role(d.case_id, p_actor) AS case_role
              FROM (SELECT DISTINCT c.case_id FROM cand c WHERE c.case_id IS NOT NULL) d
             WHERE NOT v_all
            OFFSET 0) r
  ),
  marked AS MATERIALIZED (
    SELECT m.contact_id FROM public.brain_contact_marks m WHERE m.account_id = p_account
    UNION
    SELECT ct.id FROM public.contacts ct
     WHERE ct.account_id = p_account AND (ct.opted_out_at IS NOT NULL OR ct.do_not_contact_at IS NOT NULL)
  ),
  visible AS MATERIALIZED (
    SELECT c.* FROM cand c CROSS JOIN a
      LEFT JOIN case_access ca ON ca.case_id = c.case_id
     WHERE (CASE
              WHEN v_all THEN true
              WHEN c.case_id IS NOT NULL THEN
                coalesce(ca.can_read
                         AND (c.restricted_role IS NULL OR ca.case_role = c.restricted_role
                              OR ca.case_role IN ('admin', 'super_admin')), false)
              ELSE c.created_by = p_actor
                   AND (c.restricted_role IS NULL OR c.restricted_role = a.role)
            END)
       AND NOT EXISTS (SELECT 1 FROM marked mk WHERE mk.contact_id = c.contact_id)
  ),
  scored AS (
    SELECT v.*,
           coalesce((SELECT sum(x * y) / nullif(sqrt(sum(x * x)) * sqrt(sum(y * y)), 0)
                       FROM unnest(e.vec, p_qvec) AS t(x, y)), 0)::double precision AS cos,
           coalesce(CASE WHEN q.tsq IS NULL THEN 0 ELSE ts_rank(to_tsvector('simple', v.text), q.tsq, 32) END, 0)::double precision AS kw
      FROM visible v CROSS JOIN q
      LEFT JOIN public.brain_embeddings e
        ON e.item_id = v.item_id AND e.model = p_model AND e.dim = cardinality(p_qvec)
  ),
  ranked AS MATERIALIZED (
    SELECT s.*, row_number() OVER (ORDER BY s.cos DESC, s.created_at DESC, s.item_id) AS rc,
                row_number() OVER (ORDER BY s.kw DESC, s.created_at DESC, s.item_id) AS rk
      FROM scored s
  ),
  hits AS MATERIALIZED (
    SELECT r.* FROM ranked r
     WHERE r.rc <= greatest(coalesce(p_limit, 50), 1) OR (r.rk <= greatest(coalesce(p_limit, 50), 1) AND r.kw > 0)
  ),
  -- Replaced state of the hits. replaced_by survives only when it is in
  -- this reader's visible set (live, readable, unmarked, inside the
  -- filters): a reader who can see an old version but not its
  -- replacement is told it was replaced, never by what.
  hit_state AS MATERIALIZED (
    SELECT s.item_id, s.replaced_at,
           CASE WHEN EXISTS (SELECT 1 FROM visible v WHERE v.item_id = s.replaced_by) THEN s.replaced_by END AS replaced_by
      FROM public.brain_items_replaced_state(p_account, ARRAY(SELECT h.item_id FROM hits h)) s
  ),
  -- The current version of a replaced hit, even when its words did not
  -- match: the chain of replacements from the hit, up to 5 hops (search.ts
  -- FOLD_HOPS), stopping at the first link that is not replaced or that
  -- this reader cannot see. A pin v1 replaced in its slot by v2, and v2
  -- marked replaced by a note, pulls both v2 and the note, so the chain
  -- folds to the note instead of ending at a v2 that reads as replaced.
  -- One state lookup per chain link (few: hits are capped by p_limit).
  chain AS MATERIALIZED (
    WITH RECURSIVE ch (item_id, pulled_for, depth) AS (
      SELECT hs.replaced_by, hs.item_id, 1
        FROM hit_state hs
       WHERE hs.replaced_by IS NOT NULL
      UNION
      SELECT s.replaced_by, ch.pulled_for, ch.depth + 1
        FROM ch
       CROSS JOIN LATERAL public.brain_items_replaced_state(p_account, ARRAY[ch.item_id]) s
       WHERE ch.depth < 5
         AND EXISTS (SELECT 1 FROM visible v WHERE v.item_id = s.replaced_by)
    )
    SELECT ch.item_id, ch.pulled_for FROM ch
  ),
  pulled AS MATERIALIZED (
    SELECT c.item_id, (array_agg(c.pulled_for ORDER BY c.pulled_for))[1] AS pulled_for
      FROM chain c
     WHERE NOT EXISTS (SELECT 1 FROM hits h WHERE h.item_id = c.item_id)
     GROUP BY c.item_id
  ),
  pulled_state AS MATERIALIZED (
    SELECT s.item_id, s.replaced_at,
           CASE WHEN EXISTS (SELECT 1 FROM visible v WHERE v.item_id = s.replaced_by) THEN s.replaced_by END AS replaced_by
      FROM public.brain_items_replaced_state(p_account, ARRAY(SELECT p.item_id FROM pulled p)) s
  )
  SELECT o.item_id, o.source_kind, o.source_id, o.case_id, o.contact_id, o.bank_code, o.text, o.ai_generated,
         o.created_at, o.cos, o.kw, o.replaced_at, o.replaced_by, o.pulled_for
    FROM (
      SELECT h.item_id, h.source_kind, h.source_id, h.case_id, h.contact_id, h.bank_code, h.text, h.ai_generated,
             h.created_at, h.cos, h.kw, hs.replaced_at, hs.replaced_by, NULL::uuid AS pulled_for, 0 AS grp
        FROM hits h
        LEFT JOIN hit_state hs ON hs.item_id = h.item_id
      UNION ALL
      SELECT r.item_id, r.source_kind, r.source_id, r.case_id, r.contact_id, r.bank_code, r.text, r.ai_generated,
             r.created_at, r.cos, r.kw, ps.replaced_at, ps.replaced_by, p.pulled_for, 1 AS grp
        FROM pulled p
        JOIN ranked r ON r.item_id = p.item_id
        LEFT JOIN pulled_state ps ON ps.item_id = p.item_id
    ) o
   ORDER BY o.grp, greatest(o.cos, o.kw) DESC, o.created_at DESC, o.item_id;
END;
$$;

COMMENT ON FUNCTION public.brain_search_candidates_v2(uuid, uuid, text, real[], text, uuid, uuid, text, integer) IS
  'Second brain search v2: brain_search_candidates'' rows and order, with each hit''s replaced state (replaced_by only when the reader can see it), then each item of a replaced hit''s reader-visible replacement chain (up to 5 hops) that is not a hit, with its own replaced state (pulled_for = the hit). Migration 387.';

-- ---------- 7. Privileges ----------

REVOKE ALL ON public.brain_item_replacements FROM PUBLIC, anon, authenticated, service_role;

REVOKE ALL ON FUNCTION
  public.brain_item_upsert_subject(uuid, text, text, uuid, uuid, text, text, boolean, text, uuid, text, text, timestamptz),
  public.brain_items_replaced_state(uuid, uuid[]),
  public.brain_item_mark_replaced(uuid, uuid, uuid, uuid),
  public.brain_item_unmark_replaced(uuid, uuid, uuid),
  public.brain_items_mark_state(uuid, uuid, uuid[]),
  public.brain_search_candidates_v2(uuid, uuid, text, real[], text, uuid, uuid, text, integer)
  FROM PUBLIC, anon, authenticated, service_role;

GRANT EXECUTE ON FUNCTION
  public.brain_item_upsert_subject(uuid, text, text, uuid, uuid, text, text, boolean, text, uuid, text, text, timestamptz),
  public.brain_items_replaced_state(uuid, uuid[]),
  public.brain_item_mark_replaced(uuid, uuid, uuid, uuid),
  public.brain_item_unmark_replaced(uuid, uuid, uuid),
  public.brain_items_mark_state(uuid, uuid, uuid[]),
  public.brain_search_candidates_v2(uuid, uuid, text, real[], text, uuid, uuid, text, integer)
  TO service_role;
