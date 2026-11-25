-- 333: every workspace's turn in the outbound webhooks, and how many there are.
--
-- webhook_event_outbox was one queue, oldest first, for all workspaces, and
-- an admin's own UPDATE of contacts (opted out, in, out again) queued one row
-- per contact each time: one workspace held up everybody else's case,
-- submission and opt-out events. An admin could also insert any number of
-- endpoints through the database session, past the API's checks.
--
-- 1. webhook_outbox_turns: when each workspace was last served (as 326).
-- 2. webhook_outbox_claim_turns(limit, per account, skip): the workspaces in
--    turns, at most p_per_account rows each, none of the ones in p_skip (the
--    app names those whose rows are still being sent). webhook_outbox_claim
--    (the build before 333 calls it) is the same with neither. At most once
--    as before: a claimed row is marked delivered in the same statement.
-- 3. webhook_enqueue: an opt-out of a contact with an undelivered opt-out, or
--    one queued within the last minute, adds no row. An account holds about
--    20,000 undelivered rows (counted every 200 rows of a transaction, so
--    up to 200 more per writer); past that new ones are dropped with one
--    warning per transaction and counted in webhook_outbox_dropped_seq.
--    Nothing here waits for another transaction: the count sits in a
--    sequence, not a row, as the writer holds its locks until it commits.
-- 4. webhook_endpoints_limits: at most 20 endpoints per account, switched off
--    ones included, for every writer (INSERT only: an account above it keeps
--    what it has). A new or changed url is https and at most 2,048
--    characters, a new or changed event one of WEBHOOK_EVENTS
--    (src/lib/webhooks/events.ts; outbox.test.ts compares).
--
-- Works with the build before it, and that build's successor without it.
-- RESTATES webhook_enqueue and webhook_outbox_claim (134): re-run 333 after
-- 134. Needs 134, 315. Safe to run twice. supabase/ci/verify-fair-webhooks.sql.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '333 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.webhook_outbox_claim(integer)') IS NULL
     OR to_regprocedure('public.webhook_endpoint_key()') IS NULL THEN
    RAISE EXCEPTION '333: apply 134 and 315 first';
  END IF;
END $$;

-- ---------- 1. Whose turn ----------
CREATE TABLE IF NOT EXISTS public.webhook_outbox_turns (
  account_id uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  served_at  timestamptz NOT NULL
);
ALTER TABLE public.webhook_outbox_turns ENABLE ROW LEVEL SECURITY;  -- no policy: no client row, ever
ALTER TABLE public.webhook_outbox_turns FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.webhook_outbox_turns FROM PUBLIC, anon, authenticated, service_role;

CREATE SEQUENCE IF NOT EXISTS public.webhook_outbox_dropped_seq;
REVOKE ALL ON SEQUENCE public.webhook_outbox_dropped_seq FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON SEQUENCE public.webhook_outbox_dropped_seq TO service_role;
COMMENT ON SEQUENCE public.webhook_outbox_dropped_seq IS
  'Webhook events dropped since 333 because their account had 20,000 waiting (last_value when is_called).';

CREATE INDEX IF NOT EXISTS webhook_event_outbox_account_idx
  ON public.webhook_event_outbox (account_id, id) WHERE delivered_at IS NULL;
CREATE INDEX IF NOT EXISTS webhook_event_outbox_opt_out_idx
  ON public.webhook_event_outbox (account_id, (payload ->> 'contact_id'), created_at)
  WHERE event = 'contact.opted_out';

-- ---------- 2. Claim ----------
CREATE OR REPLACE FUNCTION public.webhook_outbox_claim_turns(p_limit integer, p_per_account integer, p_skip uuid[])
RETURNS SETOF public.webhook_event_outbox
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_limit integer := greatest(0, least(coalesce(p_limit, 10), 100));
  v_each  integer := greatest(0, least(coalesce(p_per_account, v_limit), v_limit));
BEGIN
  RETURN QUERY
    WITH waiting AS MATERIALIZED (
      -- Locked here, so an overlapping claim finds the next rows.
      SELECT o.id, a.id AS account_id, t.served_at
        FROM public.accounts a
        LEFT JOIN public.webhook_outbox_turns t ON t.account_id = a.id
       CROSS JOIN LATERAL (
         SELECT x.id FROM public.webhook_event_outbox x
          WHERE x.account_id = a.id AND x.delivered_at IS NULL
          ORDER BY x.id
          LIMIT v_each
            FOR UPDATE SKIP LOCKED) o
       WHERE a.id <> ALL (coalesce(p_skip, '{}'::uuid[]))
    ), turn AS (
      SELECT w.id, w.served_at, row_number() OVER (PARTITION BY w.account_id ORDER BY w.id) AS n
        FROM waiting w
    ), picked AS MATERIALIZED (
      SELECT t.id, t.n FROM turn t ORDER BY t.n, t.served_at NULLS FIRST, t.id LIMIT v_limit
    ), claimed AS (
      UPDATE public.webhook_event_outbox o
         SET attempts = o.attempts + 1, delivered_at = now()
        FROM picked p
       WHERE o.id = p.id AND o.delivered_at IS NULL
      RETURNING o.*
    ), served AS (
      INSERT INTO public.webhook_outbox_turns (account_id, served_at)
      SELECT c.account_id, pg_catalog.clock_timestamp() FROM claimed c GROUP BY c.account_id ORDER BY c.account_id
      ON CONFLICT ON CONSTRAINT webhook_outbox_turns_pkey DO UPDATE SET served_at = EXCLUDED.served_at
    )
    SELECT c.* FROM claimed c JOIN picked p ON p.id = c.id ORDER BY p.n, c.id;
END;
$$;
REVOKE ALL ON FUNCTION public.webhook_outbox_claim_turns(integer, integer, uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.webhook_outbox_claim_turns(integer, integer, uuid[]) TO service_role;

CREATE OR REPLACE FUNCTION public.webhook_outbox_claim(p_limit int)
RETURNS SETOF public.webhook_event_outbox
LANGUAGE sql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT * FROM public.webhook_outbox_claim_turns(p_limit, p_limit, '{}'::uuid[]);
$$;
REVOKE ALL ON FUNCTION public.webhook_outbox_claim(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.webhook_outbox_claim(int) TO service_role;

-- ---------- 3. Enqueue ----------
-- wacrm.webhook_room, local to the transaction: '<account>:<n>', n more rows
-- before the next count; negative while the account is full.
CREATE OR REPLACE FUNCTION public.webhook_enqueue(p_account uuid, p_event text, p_payload jsonb)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  c_cap    constant integer := 20000;
  c_recount constant integer := 200;
  v_room   text := current_setting('wacrm.webhook_room', true);
  v_left   integer := 0;
  v_warned boolean := false;
BEGIN
  IF p_account IS NULL OR p_event IS NULL OR NOT EXISTS (
       SELECT 1 FROM public.webhook_endpoints e
        WHERE e.account_id = p_account AND e.is_active AND e.events @> ARRAY[p_event]) THEN
    RETURN false;
  END IF;

  -- The receiver hears, or has just heard, that this contact opted out.
  IF p_event = 'contact.opted_out' AND EXISTS (
       SELECT 1 FROM public.webhook_event_outbox o
        WHERE o.account_id = p_account AND o.event = 'contact.opted_out'
          AND o.payload ->> 'contact_id' = p_payload ->> 'contact_id'
          AND (o.delivered_at IS NULL OR o.created_at > now() - interval '1 minute')) THEN
    RETURN false;
  END IF;

  IF split_part(coalesce(v_room, ''), ':', 1) = p_account::text THEN
    v_left := split_part(v_room, ':', 2)::integer;
    v_warned := v_left < 0;
  END IF;
  IF v_left IN (0, -1) THEN
    IF (SELECT count(*) FROM (SELECT 1 FROM public.webhook_event_outbox o
                               WHERE o.account_id = p_account AND o.delivered_at IS NULL LIMIT c_cap) x) >= c_cap THEN
      v_left := -1 - c_recount;
    ELSE
      v_left := c_recount;
    END IF;
  END IF;
  IF v_left < 0 THEN
    PERFORM set_config('wacrm.webhook_room', p_account::text || ':' || (v_left + 1), true);
    PERFORM pg_catalog.nextval('public.webhook_outbox_dropped_seq'::regclass);
    IF NOT v_warned THEN
      RAISE WARNING 'webhook events of account % dropped: % are waiting', p_account, c_cap;
    END IF;
    RETURN false;
  END IF;
  PERFORM set_config('wacrm.webhook_room', p_account::text || ':' || (v_left - 1), true);

  INSERT INTO public.webhook_event_outbox (account_id, event, payload)
  VALUES (p_account, p_event,
          coalesce(p_payload, '{}'::jsonb) || jsonb_build_object('account_id', p_account, 'occurred_at', now()));
  RETURN true;
END;
$$;

-- ---------- 4. Endpoints ----------
CREATE OR REPLACE FUNCTION public.webhook_endpoints_limits()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF TG_OP = 'INSERT' OR NEW.url IS DISTINCT FROM OLD.url THEN
    IF char_length(NEW.url) > 2048 OR NEW.url !~ '^https://[^[:space:]]+$' THEN
      RAISE EXCEPTION 'a webhook url is https:// and at most 2048 characters'
        USING ERRCODE = '23514', HINT = 'WEBHOOK_URL';
    END IF;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.events IS DISTINCT FROM OLD.events THEN
    IF cardinality(NEW.events) > 50 OR array_position(NEW.events, NULL) IS NOT NULL OR NOT NEW.events <@ ARRAY[
      'message.received', 'message.status_updated', 'conversation.created',
      'submission_group.ready', 'submission_group.failed', 'submission_group.ended',
      'case.lead_created', 'case.stage_changed', 'contact.opted_out', 'case.file_ready'] THEN
      RAISE EXCEPTION 'a webhook subscribes to known events'
        USING ERRCODE = '23514', HINT = 'WEBHOOK_EVENTS';
    END IF;
  END IF;
  IF TG_OP = 'INSERT' THEN
    -- Held to the end of the transaction: parallel inserts count one by one.
    PERFORM pg_advisory_xact_lock(hashtextextended('webhook_endpoints:' || NEW.account_id::text, 0));
    IF (SELECT count(*) FROM public.webhook_endpoints e WHERE e.account_id = NEW.account_id) >= 20 THEN
      RAISE EXCEPTION 'a workspace has at most 20 webhook endpoints'
        USING ERRCODE = '54000', HINT = 'TOO_MANY_WEBHOOKS';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.webhook_endpoints_limits() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS webhook_endpoints_limits ON public.webhook_endpoints;
CREATE TRIGGER webhook_endpoints_limits
  BEFORE INSERT OR UPDATE OF url, events ON public.webhook_endpoints
  FOR EACH ROW EXECUTE FUNCTION public.webhook_endpoints_limits();

RESET lock_timeout;
