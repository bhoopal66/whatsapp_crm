-- 326: every workspace's turn in the inbound retry queue.
--
-- webhook_inbox_claim took the oldest due row of all workspaces, and the
-- cron claims one row at a time. One workspace posting thousands of
-- receipts for messages that do not exist (each is retried twice) kept
-- everybody else's customer messages waiting for hours.
--
-- 1. webhook_inbox_turns: when each workspace was last served. A rank
--    within one call would not be fair, since each call takes one row.
-- 2. webhook_inbox_claim: the workspace served longest ago first, one row
--    each per round; messages before receipts, and every tenth call the
--    other way round, so receipts never wait for good either. Only the row
--    taken is locked: an overlapping tick finds the next workspace's row,
--    not an empty answer.
--
-- Signature, lease, attempts and grants are unchanged: the running build
-- works with it. RESTATES webhook_inbox_claim (264): re-run 326 after 264.
-- Needs 264. Safe to run twice. supabase/ci/verify-fair-inbox.sql.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '326 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.webhook_inbox_claim(integer)') IS NULL THEN
    RAISE EXCEPTION '326: apply 264 first';
  END IF;
END $$;

-- ---------- 1. Whose turn ----------
CREATE TABLE IF NOT EXISTS public.webhook_inbox_turns (
  account_id uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  served_at  timestamptz NOT NULL
);
ALTER TABLE public.webhook_inbox_turns ENABLE ROW LEVEL SECURITY;  -- no policy: no client row, ever
ALTER TABLE public.webhook_inbox_turns FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.webhook_inbox_turns FROM PUBLIC, anon, authenticated, service_role;

CREATE SEQUENCE IF NOT EXISTS public.webhook_inbox_claim_seq;
REVOKE ALL ON SEQUENCE public.webhook_inbox_claim_seq FROM PUBLIC, anon, authenticated, service_role;

CREATE INDEX IF NOT EXISTS webhook_inbox_turn_idx
  ON public.webhook_inbox (account_id, (kind = 'status'), received_at)
  WHERE done_at IS NULL AND dead_at IS NULL;

-- ---------- 2. Claim ----------
-- The generic plan is forced because a constant folds
-- `(kind = 'status') = false` into `kind <> 'status'`, which the index
-- does not know.
CREATE OR REPLACE FUNCTION public.webhook_inbox_claim(p_limit integer DEFAULT 1)
RETURNS TABLE (
  id uuid, account_id uuid, channel uuid, provider text, event_key text,
  kind text, payload jsonb, received_at timestamptz, attempt integer)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
SET plan_cache_mode = 'force_generic_plan'
AS $$
#variable_conflict use_column
DECLARE
  v_left    integer := greatest(1, least(coalesce(p_limit, 1), 50));
  v_lanes   boolean[] := ARRAY[false, true];  -- is it a receipt?
  v_status  boolean;
  v_account uuid;
  v_found   boolean;
  v_served  uuid[] := '{}';
  v_row     public.webhook_inbox%ROWTYPE;
BEGIN
  -- As 264 has it: a lease that ran out on the last attempt.
  UPDATE public.webhook_inbox w
     SET claimed_at = NULL,
         done_at = CASE WHEN w.kind = 'status' THEN now() END,
         dead_at = CASE WHEN w.kind <> 'status' THEN now() END,
         payload = CASE WHEN w.kind = 'status' THEN '{}'::jsonb ELSE w.payload END,
         last_error = coalesce(w.last_error, 'processing did not finish')
   WHERE w.id IN (
     SELECT x.id FROM public.webhook_inbox x
      WHERE x.done_at IS NULL AND x.dead_at IS NULL AND x.attempts >= 8
        AND x.claimed_at < now() - interval '5 minutes'
      FOR UPDATE SKIP LOCKED);

  IF pg_catalog.nextval('public.webhook_inbox_claim_seq'::regclass) % 10 = 0 THEN
    v_lanes := ARRAY[true, false];
  END IF;

  <<claiming>>
  FOREACH v_status IN ARRAY v_lanes LOOP
    LOOP
      v_found := false;
      FOR v_account IN
        SELECT a.id
          FROM public.accounts a
          LEFT JOIN public.webhook_inbox_turns t ON t.account_id = a.id
         CROSS JOIN LATERAL (
           SELECT x.received_at FROM public.webhook_inbox x
            WHERE x.account_id = a.id AND (x.kind = 'status') = v_status
              AND x.done_at IS NULL AND x.dead_at IS NULL AND x.attempts < 8
              AND x.next_attempt_at <= now()
              AND (x.claimed_at IS NULL OR x.claimed_at < now() - interval '5 minutes')
            ORDER BY x.received_at
            LIMIT 1) oldest
         ORDER BY t.served_at NULLS FIRST, oldest.received_at, a.id
      LOOP
        UPDATE public.webhook_inbox w
           SET claimed_at = now(), attempts = w.attempts + 1
         WHERE w.id = (
           SELECT x.id FROM public.webhook_inbox x
            WHERE x.account_id = v_account AND (x.kind = 'status') = v_status
              AND x.done_at IS NULL AND x.dead_at IS NULL AND x.attempts < 8
              AND x.next_attempt_at <= now()
              AND (x.claimed_at IS NULL OR x.claimed_at < now() - interval '5 minutes')
            ORDER BY x.received_at
            LIMIT 1
            FOR UPDATE SKIP LOCKED)
        RETURNING w.* INTO v_row;
        CONTINUE WHEN NOT FOUND;

        v_found := true;
        v_left := v_left - 1;
        v_served := array_append(v_served, v_account);
        id := v_row.id;
        account_id := v_row.account_id;
        channel := v_row.channel;
        provider := v_row.provider;
        event_key := v_row.event_key;
        kind := v_row.kind;
        payload := v_row.payload;
        received_at := v_row.received_at;
        attempt := v_row.attempts;
        RETURN NEXT;
        EXIT claiming WHEN v_left = 0;
      END LOOP;
      EXIT WHEN NOT v_found;
    END LOOP;
  END LOOP;

  -- Last and in id order, so two calls never wait on each other crosswise.
  INSERT INTO public.webhook_inbox_turns (account_id, served_at)
  SELECT s.a, pg_catalog.clock_timestamp() FROM unnest(v_served) s(a) GROUP BY s.a ORDER BY s.a
  ON CONFLICT ON CONSTRAINT webhook_inbox_turns_pkey DO UPDATE SET served_at = EXCLUDED.served_at;
END $$;

REVOKE ALL ON FUNCTION public.webhook_inbox_claim(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.webhook_inbox_claim(integer) TO service_role;

RESET lock_timeout;
