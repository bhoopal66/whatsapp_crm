-- ============================================================
-- 389_personal_group_import.sql — the one-time import of a personal
-- number's WhatsApp groups and their text history.
--
-- A staff member's personal OpenWA number (190) is in groups of its
-- own. 388 lets those groups live in `whatsapp_groups` on the personal
-- number (its guard stamps `personal_owner_id` from the channel's owner
-- on INSERT). This file adds the job state of a background import that
-- brings them in once, with their chat, the way 191 imports a personal
-- number's one-to-one chats:
--
--   personal_group_imports       one job per personal OpenWA number
--                                (queued → listing → running → done;
--                                paused while the number is disconnected
--                                or its owner deactivated), with
--                                counters and a lease.
--   personal_group_import_groups the number's group chats and each one's
--                                progress: the `whatsapp_groups` row it
--                                was filed as, attempts, the next history
--                                read size (2000 → 500 → 100), and how
--                                many messages it brought in.
--
-- The job (`lib/groups/personal-group-import.ts`, on the automations
-- cron) claims one job at a time through claim_personal_group_import,
-- lists the number's groups, files each one through the same snapshot
-- write Sync uses, and reads its history text-only (media become
-- placeholders) into `whatsapp_group_messages`, deduped on
-- (group_id, wa_message_id). Group traffic never enters `messages`.
--
-- Queueing: every existing personal OpenWA number gets a job here; a
-- number linked later gets one from the job itself, which enqueues every
-- connected personal number without one on each tick (as 191's import
-- does). Both are ON CONFLICT DO NOTHING: a finished job is never
-- requeued.
--
-- Service role only: RLS on, no grant to anon or authenticated (191's
-- grants). Every statement is guarded; the file is re-runnable and
-- restates nothing an earlier file defines.
-- ============================================================

-- ---------- 0. Precondition, before any change ----------

-- The import files groups on a personal number, which only 388's guard
-- accepts (and stamps personal_owner_id); without 388 every filed group
-- would be refused, or land as a company group. As 130: the scan stores
-- the refusal and makes the session read-only without raising (so it
-- persists under autocommit), the next statement raises it; a plain
-- `psql -f` carries on and the read-only session refuses every later
-- statement.
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM information_schema.columns
                  WHERE table_schema = 'public' AND table_name = 'whatsapp_groups'
                    AND column_name = 'personal_owner_id') THEN
    v_refusal := '389: whatsapp_groups.personal_owner_id is missing; apply 388_personal_number_groups.sql first';
  END IF;
  PERFORM set_config('pgi389.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('pgi389.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '389 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('pgi389.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.personal_group_imports (
  config_id         uuid PRIMARY KEY REFERENCES public.whatsapp_config(id) ON DELETE CASCADE,
  account_id        uuid NOT NULL,
  user_id           uuid NOT NULL,
  status            text NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued', 'listing', 'running', 'paused', 'done', 'failed')),
  groups_total      int NOT NULL DEFAULT 0,
  groups_done       int NOT NULL DEFAULT 0,
  messages_imported int NOT NULL DEFAULT 0,
  last_error        text,
  lease_until       timestamptz,
  started_at        timestamptz,
  finished_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.personal_group_import_groups (
  config_id         uuid REFERENCES public.personal_group_imports(config_id) ON DELETE CASCADE,
  chat_id           text,
  name              text,
  chat_ts           timestamptz,
  -- The whatsapp_groups row the group was filed as; a group deleted
  -- later keeps its progress row without the link.
  group_id          uuid REFERENCES public.whatsapp_groups(id) ON DELETE SET NULL,
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'done', 'skipped', 'failed')),
  attempts          int NOT NULL DEFAULT 0,
  next_limit        int NOT NULL DEFAULT 2000,
  messages_imported int NOT NULL DEFAULT 0,
  last_error        text,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (config_id, chat_id)
);

-- A deleted group sets its import rows' link to NULL: an index keeps
-- that from scanning the table.
CREATE INDEX IF NOT EXISTS personal_group_import_groups_group_idx
  ON public.personal_group_import_groups (group_id)
  WHERE group_id IS NOT NULL;

COMMENT ON TABLE public.personal_group_imports IS
  'One-time import of a personal number''s WhatsApp groups and their text history, one job per whatsapp_config row; driven by a cron through claim_personal_group_import. Service role only. Migration 389.';
COMMENT ON TABLE public.personal_group_import_groups IS
  'The group chats of a personal_group_imports job and their progress. Service role only. Migration 389.';

ALTER TABLE public.personal_group_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.personal_group_import_groups ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.personal_group_imports FROM PUBLIC, anon, authenticated;
REVOKE ALL ON public.personal_group_import_groups FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.personal_group_imports TO service_role;
GRANT ALL ON public.personal_group_import_groups TO service_role;

-- 191's claim, on this file's table: the oldest open job whose lease has
-- run out, leased for p_lease_seconds. A number whose 191 chat-history
-- import is still open (exists, not done/failed) is left alone: two
-- imports must not read one gateway session at once.
CREATE OR REPLACE FUNCTION public.claim_personal_group_import(p_lease_seconds int)
RETURNS SETOF public.personal_group_imports
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  IF p_lease_seconds IS NULL OR p_lease_seconds < 1 THEN
    RAISE EXCEPTION 'lease must be at least one second' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
  UPDATE personal_group_imports i
     SET lease_until = now() + make_interval(secs => p_lease_seconds),
         started_at  = coalesce(i.started_at, now()),
         updated_at  = now()
   WHERE i.config_id = (
     SELECT j.config_id FROM personal_group_imports j
      WHERE j.status IN ('queued', 'listing', 'running', 'paused')
        AND (j.lease_until IS NULL OR j.lease_until < now())
        AND NOT EXISTS (
          SELECT 1 FROM personal_history_imports h
           WHERE h.config_id = j.config_id
             AND h.status NOT IN ('done', 'failed'))
      ORDER BY j.created_at, j.config_id
      LIMIT 1
      FOR UPDATE SKIP LOCKED)
  RETURNING i.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_personal_group_import(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_personal_group_import(int) TO service_role;

-- Every personal OpenWA number there is now. One not connected waits
-- 'paused' in the job until it is.
INSERT INTO public.personal_group_imports (config_id, account_id, user_id)
SELECT w.id, w.account_id, w.user_id
  FROM public.whatsapp_config w
 WHERE w.is_personal
   AND w.provider = 'openwa'
   AND w.user_id IS NOT NULL
ON CONFLICT (config_id) DO NOTHING;
