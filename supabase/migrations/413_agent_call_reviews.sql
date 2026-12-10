-- ============================================================
-- 413_agent_call_reviews.sql — automatic AI reviews of new agents' calls
-- (docs/agent-reviews.md, "Automatic AI reviews").
--
-- 403 lets a team leader review a new agent's conversation by hand. Here
-- the app does it by itself: every night, for every new agent (403's
-- rule: their first 30 days), it takes the day's three longest recorded
-- calls of a minute or more, writes them down on the operator's own
-- speech server, and asks the workspace's AI for 402's report. This file
-- holds the switch, the queue and who sees the scores.
--
--   agent_call_review_settings  the switch per workspace, OFF by default
--                               (no row = off), and why the job last
--                               stopped. Written by
--                               agent_call_review_set_enabled() (owner or
--                               admin of the ACTIVE account) and the job.
--   agent_call_reviews          one row per picked call: its state and
--                               the score. No word of the call: the text
--                               stays in call_transcripts (357) and the
--                               report in call_analyses (402), and both
--                               go with the recording. The score stays:
--                               it is about our own staff.
--
-- The same sample for everyone, so averages compare: completed days in
-- Dubai time only, the longest three per agent and day, never a call
-- between staff. A call that turns out to hold no conversation is
-- 'skipped' and the next longest takes its place (at most eight tried);
-- a 'failed' one is not replaced.
--
-- Who reads: the people who may read 403's reviews of that agent (owner,
-- admin, an HR role, the leader of their team) and never the agent. A
-- reader who cannot open the call (pbx_can_view_call) gets the score and
-- no call id. No client reads or writes either table: the screen uses
-- agent_call_review_overview() and agent_call_review_calls(); the job
-- uses agent_call_reviews_* on the service role.
--
-- ai_usage_log_mode_check gains 'call_review', and call_transcripts (357)
-- refuses a row for a recording that has been erased.
--
-- Needs 384, 402 and 403. Independent of 412. Re-runnable: the refusals
-- run before the first DDL and turn the session read-only (as 384 does);
-- the usage-mode list is restated only while it lacks 'call_review'.
-- Asserted by verify-agent-call-reviews.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$
DECLARE
  v_refusal text := '';
BEGIN
  IF to_regclass('public.call_analyses') IS NULL
     OR to_regprocedure('public.agent_review_me(uuid)') IS NULL
     OR to_regprocedure('public.agent_review_sees_all(uuid, uuid)') IS NULL
     OR to_regprocedure('public.agent_review_leads(uuid, uuid, uuid)') IS NULL THEN
    v_refusal := '413: call_analyses or the agent review functions are missing; apply 402 and 403 first';
  ELSIF (SELECT count(*) FROM pg_constraint
          WHERE conrelid = 'public.ai_usage_log'::regclass
            AND conname = 'ai_usage_log_mode_check' AND contype = 'c'
            AND pg_get_constraintdef(oid) LIKE '%brain_test%') <> 1 THEN
    v_refusal := '413: ai_usage_log_mode_check is not the list 384 leaves; apply 384_brain_sync.sql first';
  ELSIF NOT EXISTS (SELECT 1 FROM pg_constraint
                     WHERE conrelid = 'public.ai_usage_log'::regclass
                       AND conname = 'ai_usage_log_mode_check' AND contype = 'c'
                       AND pg_get_constraintdef(oid) LIKE '%call_review%')
    AND EXISTS (SELECT 1 FROM public.ai_usage_log
                 WHERE mode NOT IN ('auto_reply', 'draft', 'translate', 'hr_agent', 'kb_learn', 'chat_assist', 'meeting_notes', 'call_transcribe', 'brain_test', 'call_review')) THEN
    v_refusal := '413: ai_usage_log holds a mode this list does not name; look at it first';
  END IF;
  PERFORM set_config('acr413.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('acr413.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '%', current_setting('acr413.refusal');
  END IF;
END $$;

-- ------------------------------------------------------------
-- 1. Usage log mode: the whole list, restated once.
-- ------------------------------------------------------------
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_usage_log'::regclass
                    AND conname = 'ai_usage_log_mode_check' AND contype = 'c'
                    AND pg_get_constraintdef(oid) LIKE '%call_review%') THEN
    ALTER TABLE public.ai_usage_log
      DROP CONSTRAINT ai_usage_log_mode_check,
      ADD CONSTRAINT ai_usage_log_mode_check
        CHECK (mode IN ('auto_reply', 'draft', 'translate', 'hr_agent', 'kb_learn', 'chat_assist', 'meeting_notes', 'call_transcribe', 'brain_test', 'call_review')) NOT VALID;
    ALTER TABLE public.ai_usage_log VALIDATE CONSTRAINT ai_usage_log_mode_check;
  END IF;
END $$;

-- ------------------------------------------------------------
-- 2. The switch and the queue
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.agent_call_review_settings (
  account_id    uuid PRIMARY KEY REFERENCES public.accounts(id) ON DELETE CASCADE,
  enabled       boolean NOT NULL DEFAULT false,
  updated_at    timestamptz NOT NULL DEFAULT now(),
  updated_by    uuid NULL REFERENCES auth.users(id) ON DELETE SET NULL,
  -- The job's last look, and why it stopped early (a short code, never a
  -- provider's words); NULL while nothing is in its way.
  last_run_at   timestamptz NULL,
  paused_reason text NULL CHECK (paused_reason ~ '^[a-z_]{1,40}$'),
  paused_since  timestamptz NULL,
  CONSTRAINT agent_call_review_settings_paused_check
    CHECK ((paused_reason IS NULL) = (paused_since IS NULL))
);
COMMENT ON TABLE public.agent_call_review_settings IS
  'Automatic AI reviews of new agents'' calls (413): off by default, no row = off. No client grant: written by agent_call_review_set_enabled() and the job.';

CREATE TABLE IF NOT EXISTS public.agent_call_reviews (
  call_id      uuid PRIMARY KEY,
  account_id   uuid NOT NULL,
  -- Who was on the call when it was picked (calls.user_id).
  agent_id     uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  -- The call's day in Dubai time, and its place in that day's sample.
  call_day     date NOT NULL,
  pick_no      smallint NOT NULL CHECK (pick_no BETWEEN 1 AND 50),
  started_at   timestamptz NOT NULL,
  talk_seconds integer NOT NULL CHECK (talk_seconds >= 0),
  state        text NOT NULL DEFAULT 'queued'
               CHECK (state IN ('queued', 'working', 'done', 'failed', 'skipped')),
  attempts     smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10),
  due_at       timestamptz NOT NULL DEFAULT now(),
  claim_id     uuid NULL,
  claimed_at   timestamptz NULL,
  -- Why it was skipped, failed or put back: a short code.
  reason       text NULL CHECK (reason ~ '^[a-z_]{1,40}$'),
  score        smallint NULL CHECK (score BETWEEN 1 AND 10),
  reviewed_at  timestamptz NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_call_reviews_call_fkey FOREIGN KEY (call_id, account_id)
    REFERENCES public.calls (id, account_id) ON DELETE CASCADE,
  CONSTRAINT agent_call_reviews_done_check CHECK (
    (state = 'done') = (score IS NOT NULL) AND (state = 'done') = (reviewed_at IS NOT NULL)),
  CONSTRAINT agent_call_reviews_claim_check CHECK (
    (state = 'working') = (claim_id IS NOT NULL) AND (state = 'working') = (claimed_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS agent_call_reviews_agent_idx
  ON public.agent_call_reviews (account_id, agent_id, call_day);
CREATE INDEX IF NOT EXISTS agent_call_reviews_open_idx
  ON public.agent_call_reviews (account_id, call_day DESC, pick_no)
  WHERE state IN ('queued', 'working');
-- For the cascade from auth.users.
CREATE INDEX IF NOT EXISTS agent_call_reviews_user_idx
  ON public.agent_call_reviews (agent_id);
COMMENT ON TABLE public.agent_call_reviews IS
  'The calls picked for an automatic AI review and their scores (413). Holds no word of a call. No client grant: read through agent_call_review_overview() and agent_call_review_calls().';

ALTER TABLE public.agent_call_review_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_call_reviews ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_call_review_settings, public.agent_call_reviews
  FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.agent_call_review_settings, public.agent_call_reviews TO service_role;

-- ------------------------------------------------------------
-- 3. No transcript of an erased recording
-- ------------------------------------------------------------
-- 357 deletes the transcript when its recording is marked erased. A job
-- that had looked at the recording a moment before could still start one:
-- the row in call_recordings stays, so the foreign key lets it in. The
-- locks wait for an erasure under way. The call comes first, as in every
-- eraser and in a legal hold: privacy_subject_erase deletes the transcript
-- before the recording, and with the recording locked first here the two
-- deadlocked and the customer's erasure was the one that failed. The error is
-- the foreign key's: the writers already read that one as "the recording is
-- gone". An upsert fires this as well, and an UPDATE finds no row to write
-- to.
CREATE OR REPLACE FUNCTION public.call_transcripts_refuse_erased()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_erased timestamptz;
BEGIN
  PERFORM 1 FROM calls c WHERE c.id = NEW.call_id FOR KEY SHARE;
  SELECT rec.erased_at INTO v_erased
    FROM call_recordings rec
   WHERE rec.call_id = NEW.call_id
     FOR SHARE;
  IF v_erased IS NOT NULL THEN
    RAISE EXCEPTION 'the recording was erased' USING ERRCODE = '23503';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS call_transcripts_refuse_erased ON public.call_transcripts;
CREATE TRIGGER call_transcripts_refuse_erased BEFORE INSERT ON public.call_transcripts
  FOR EACH ROW EXECUTE FUNCTION public.call_transcripts_refuse_erased();

-- ------------------------------------------------------------
-- 4. The switch's writers (as the caller)
-- ------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.agent_call_review_set_enabled(p_enabled boolean)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid := current_account_id();
BEGIN
  IF p_enabled IS NULL THEN
    RAISE EXCEPTION 'enabled must be true or false' USING ERRCODE = '22023';
  END IF;
  IF v_account IS NULL OR NOT is_account_member(v_account, 'admin') THEN
    RAISE EXCEPTION 'Only an owner or admin can switch automatic call reviews'
      USING ERRCODE = '42501';
  END IF;
  INSERT INTO agent_call_review_settings AS s (account_id, enabled, updated_at, updated_by)
  VALUES (v_account, p_enabled, now(), auth.uid())
  ON CONFLICT (account_id) DO UPDATE
    SET enabled = EXCLUDED.enabled, updated_at = now(), updated_by = EXCLUDED.updated_by,
        -- An old reason says nothing about the next run.
        last_run_at = NULL, paused_reason = NULL, paused_since = NULL
    WHERE s.enabled IS DISTINCT FROM EXCLUDED.enabled;
  RETURN p_enabled;
END;
$$;

-- Failed reviews of the last 14 days back in the queue, with their tries:
-- for after an outage is fixed. Returns how many.
CREATE OR REPLACE FUNCTION public.agent_call_review_retry_failed()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid := current_account_id();
  v_n integer;
BEGIN
  IF v_account IS NULL OR NOT is_account_member(v_account, 'admin') THEN
    RAISE EXCEPTION 'Only an owner or admin can retry call reviews' USING ERRCODE = '42501';
  END IF;
  UPDATE agent_call_reviews
     SET state = 'queued', attempts = 0, due_at = now(), reason = NULL, updated_at = now()
   WHERE account_id = v_account AND state = 'failed'
     AND call_day >= (now() AT TIME ZONE 'Asia/Dubai')::date - 14;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- ------------------------------------------------------------
-- 5. The job's functions (service role)
-- ------------------------------------------------------------

-- Fills the sample: for each new agent and each of the last seven
-- completed Dubai days, the longest calls not looked at yet, until three
-- count (a skipped one does not) or eight were tried. Returns how many it
-- added. p_now is for the tests.
CREATE OR REPLACE FUNCTION public.agent_call_reviews_pick(
  p_account uuid, p_now timestamptz DEFAULT now())
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  -- An hour past midnight: the evening's last recordings are in by then.
  v_last  date := ((p_now - interval '1 hour') AT TIME ZONE 'Asia/Dubai')::date - 1;
  v_first date := v_last - 6;
  v_n     integer;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM agent_call_review_settings s
                  WHERE s.account_id = p_account AND s.enabled) THEN
    RETURN 0;
  END IF;
  -- One picker at a time, so three a day hold under races.
  PERFORM pg_advisory_xact_lock(hashtext('agent_call_reviews:' || p_account::text));

  -- Left over from long before (the switch was off, a service was down).
  UPDATE agent_call_reviews r
     SET state = 'skipped', reason = 'expired', updated_at = now()
   WHERE r.account_id = p_account AND r.state = 'queued' AND r.call_day < v_last - 13;

  INSERT INTO agent_call_reviews
    (call_id, account_id, agent_id, call_day, pick_no, started_at, talk_seconds)
  SELECT x.id, p_account, a.user_id, d.day, coalesce(h.tried, 0) + x.n, x.started_at, x.talk_seconds
    FROM (SELECT p.user_id, p.created_at
            FROM profiles p
           WHERE p.account_id = p_account AND p.deactivated_at IS NULL
             AND p.account_role::text <> 'bank_guest'
             AND p.created_at > (v_first::timestamp AT TIME ZONE 'Asia/Dubai') - interval '30 days') a
   CROSS JOIN (SELECT g.day, g.day::timestamp AT TIME ZONE 'Asia/Dubai' AS from_at,
                      (g.day + 1)::timestamp AT TIME ZONE 'Asia/Dubai' AS to_at
                 FROM (SELECT v_first + i AS day FROM generate_series(0, 6) i) g) d
    LEFT JOIN (SELECT r.agent_id, r.call_day, count(*)::int AS tried,
                      (count(*) FILTER (WHERE r.state <> 'skipped'))::int AS kept
                 FROM agent_call_reviews r
                WHERE r.account_id = p_account AND r.call_day >= v_first
                GROUP BY r.agent_id, r.call_day) h
      ON h.agent_id = a.user_id AND h.call_day = d.day
   CROSS JOIN LATERAL (
     SELECT z.id, z.started_at, z.talk_seconds,
            (row_number() OVER (ORDER BY z.talk_seconds DESC, z.id))::int AS n
       FROM (SELECT y.id, y.started_at, y.talk_seconds
               FROM (SELECT c.id, c.started_at, c.talk_seconds
                       FROM calls c
                      WHERE c.user_id = a.user_id AND c.account_id = p_account
                        AND c.started_at >= greatest(d.from_at, a.created_at)
                        AND c.started_at < least(d.to_at, a.created_at + interval '30 days')
                        AND c.direction <> 'internal'
                        AND c.talk_seconds >= 60
                        AND c.recording_state = 'fetched' AND c.erased_at IS NULL
                        AND NOT EXISTS (SELECT 1 FROM agent_call_reviews q WHERE q.call_id = c.id)
                      -- OFFSET 0: longest first, and playback asked about
                      -- only as many of them as it takes.
                      ORDER BY c.talk_seconds DESC, c.id
                     OFFSET 0) y
              WHERE pbx_recording_playable(y.id)
              LIMIT greatest(0, least(3 - coalesce(h.kept, 0), 8 - coalesce(h.tried, 0)))) z) x
  ON CONFLICT (call_id) DO NOTHING;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- The next call to review, claimed for 45 minutes under p_claim, or NULL.
-- The newest day first, and in it every agent's longest call before
-- anyone's second. The call is looked at again: erased, moved to someone
-- else, no longer playable, or its agent gone, it is skipped.
CREATE OR REPLACE FUNCTION public.agent_call_reviews_claim(
  p_account uuid, p_claim uuid, p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_row  agent_call_reviews;
  v_call calls;
  v_skip text;
BEGIN
  IF p_claim IS NULL OR NOT EXISTS (
       SELECT 1 FROM agent_call_review_settings s
        WHERE s.account_id = p_account AND s.enabled) THEN
    RETURN NULL;
  END IF;
  -- Interrupted on its last try (a restart, a crash).
  UPDATE agent_call_reviews r
     SET state = 'failed', reason = 'interrupted', claim_id = NULL, claimed_at = NULL,
         updated_at = now()
   WHERE r.account_id = p_account AND r.state = 'working' AND r.attempts >= 3
     AND r.claimed_at < p_now - interval '45 minutes';
  LOOP
    SELECT * INTO v_row
      FROM agent_call_reviews r
     WHERE r.account_id = p_account
       AND ((r.state = 'queued' AND r.due_at <= p_now)
         OR (r.state = 'working' AND r.claimed_at < p_now - interval '45 minutes'))
     ORDER BY r.call_day DESC, r.pick_no, r.talk_seconds DESC, r.call_id
     LIMIT 1
       FOR UPDATE SKIP LOCKED;
    IF NOT FOUND THEN
      RETURN NULL;
    END IF;
    SELECT * INTO v_call FROM calls c WHERE c.id = v_row.call_id;
    v_skip := CASE
      WHEN v_call.erased_at IS NOT NULL THEN 'call_gone'
      WHEN v_call.user_id IS DISTINCT FROM v_row.agent_id THEN 'call_moved'
      WHEN NOT EXISTS (SELECT 1 FROM profiles p
                        WHERE p.account_id = p_account AND p.user_id = v_row.agent_id
                          AND p.deactivated_at IS NULL) THEN 'agent_left'
      WHEN NOT pbx_recording_playable(v_row.call_id) THEN 'not_playable'
    END;
    EXIT WHEN v_skip IS NULL;
    UPDATE agent_call_reviews r
       SET state = 'skipped', reason = v_skip, claim_id = NULL, claimed_at = NULL,
           updated_at = now()
     WHERE r.call_id = v_row.call_id;
  END LOOP;
  UPDATE agent_call_reviews r
     SET state = 'working', attempts = r.attempts + 1, claim_id = p_claim,
         claimed_at = p_now, reason = NULL, updated_at = now()
   WHERE r.call_id = v_row.call_id
   RETURNING * INTO v_row;
  RETURN (
    SELECT jsonb_build_object(
      'call_id', v_row.call_id, 'attempts', v_row.attempts,
      'direction', v_call.direction, 'started_at', v_call.started_at,
      'talk_seconds', v_row.talk_seconds,
      'storage_path', rec.storage_path, 'bytes', rec.bytes,
      'transcript_status', t.status, 'transcript_attempts', coalesce(t.attempts, 0),
      'transcript_updated_at', t.updated_at,
      -- A person may have had it analysed already: its score, no words.
      'report_score', an.agent_score)
      FROM call_recordings rec
      LEFT JOIN call_transcripts t ON t.call_id = rec.call_id
      LEFT JOIN call_analyses an ON an.call_id = rec.call_id
     WHERE rec.call_id = v_row.call_id);
END;
$$;

-- Settles a claimed call. p_outcome: 'done' (with the score), 'skipped'
-- or 'failed' (with a reason), or 'retry' after p_retry_minutes; a retry
-- whose third try this was is a failure, unless p_refund gives the try
-- back (the trouble was not this call's). Returns the state it is in now,
-- or NULL when the claim is no longer the caller's.
CREATE OR REPLACE FUNCTION public.agent_call_reviews_finish(
  p_call uuid, p_claim uuid, p_outcome text, p_score integer DEFAULT NULL,
  p_reason text DEFAULT NULL, p_retry_minutes integer DEFAULT 60,
  p_refund boolean DEFAULT false)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_attempts integer;
  v_state text;
BEGIN
  IF p_outcome IS NULL OR p_outcome NOT IN ('done', 'skipped', 'failed', 'retry')
     OR (p_outcome = 'done') <> (p_score IS NOT NULL)
     OR (p_outcome <> 'done' AND p_reason IS NULL) THEN
    RAISE EXCEPTION 'bad outcome' USING ERRCODE = '22023';
  END IF;
  SELECT r.attempts INTO v_attempts FROM agent_call_reviews r
   WHERE r.call_id = p_call AND r.state = 'working' AND r.claim_id = p_claim
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  IF p_refund THEN
    v_attempts := greatest(0, v_attempts - 1);
  END IF;
  v_state := CASE
    WHEN p_outcome <> 'retry' THEN p_outcome
    WHEN v_attempts >= 3 THEN 'failed'
    ELSE 'queued'
  END;
  UPDATE agent_call_reviews r
     SET state = v_state, attempts = v_attempts, claim_id = NULL, claimed_at = NULL,
         score = CASE WHEN v_state = 'done' THEN p_score END,
         reviewed_at = CASE WHEN v_state = 'done' THEN now() END,
         reason = CASE WHEN v_state = 'done' THEN NULL ELSE p_reason END,
         due_at = CASE WHEN v_state = 'queued'
                       THEN now() + make_interval(mins => greatest(0, coalesce(p_retry_minutes, 60)))
                       ELSE r.due_at END,
         updated_at = now()
   WHERE r.call_id = p_call;
  RETURN v_state;
END;
$$;

-- The end of a run: when, and why it stopped early (NULL: nothing in its
-- way). paused_since keeps the start of an unbroken stop.
CREATE OR REPLACE FUNCTION public.agent_call_reviews_note_run(p_account uuid, p_paused text)
RETURNS void
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  UPDATE agent_call_review_settings s
     SET last_run_at = now(),
         paused_reason = p_paused,
         paused_since = CASE WHEN p_paused IS NULL THEN NULL
                             ELSE coalesce(s.paused_since, now()) END
   WHERE s.account_id = p_account AND s.enabled
$$;

-- ------------------------------------------------------------
-- 6. The screen's readers (as the caller)
-- ------------------------------------------------------------

-- Whose scores may the caller see? 403's readers of a review, minus "wrote
-- it": nobody wrote these. Never their own.
CREATE OR REPLACE FUNCTION public.agent_call_review_can_view(p_account uuid, p_agent uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM agent_review_me(auth.uid()) me WHERE me.account_id = p_account)
     AND p_agent IS NOT NULL AND p_agent <> auth.uid()
     AND (agent_review_sees_all(p_account, auth.uid())
          OR agent_review_leads(p_account, auth.uid(), p_agent))
$$;

-- The switch, the job's state, and one line per agent the caller may see:
-- everyone in their first 30 days, and anyone who joined in the last 60
-- and has been reviewed. NULL for a caller who may see nobody's scores by
-- role (an agent, a bank guest), like an unknown workspace.
CREATE OR REPLACE FUNCTION public.agent_call_review_overview()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid;
  v_role text;
  v_today date := (now() AT TIME ZONE 'Asia/Dubai')::date;
  v_set agent_call_review_settings;
BEGIN
  SELECT me.account_id, me.account_role INTO v_account, v_role
    FROM agent_review_me(auth.uid()) me;
  IF v_account IS NULL
     OR NOT (agent_review_sees_all(v_account, auth.uid())
             OR (v_role = 'team_leader'
                 AND EXISTS (SELECT 1 FROM teams t
                              WHERE t.account_id = v_account AND t.leader_user_id = auth.uid()))) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO v_set FROM agent_call_review_settings s WHERE s.account_id = v_account;
  RETURN jsonb_build_object(
    'enabled', coalesce(v_set.enabled, false),
    'can_manage', v_role IN ('owner', 'admin'),
    'last_run_at', v_set.last_run_at,
    'paused_reason', v_set.paused_reason,
    'paused_since', v_set.paused_since,
    'agents', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'user_id', p.user_id, 'name', p.full_name, 'joined_at', p.created_at,
               'window_ends_at', p.created_at + interval '30 days',
               'reviewed', coalesce(s.reviewed, 0), 'average', s.average,
               'recent_reviewed', coalesce(s.recent_reviewed, 0),
               'recent_average', s.recent_average,
               'waiting', coalesce(s.waiting, 0), 'failed', coalesce(s.failed, 0),
               'last_call_day', s.last_call_day)
             ORDER BY p.full_name, p.user_id)
        FROM profiles p
        LEFT JOIN (
          SELECT r.agent_id,
                 count(*) FILTER (WHERE r.state = 'done') AS reviewed,
                 round(avg(r.score), 1) AS average,
                 count(*) FILTER (WHERE r.state = 'done' AND r.call_day >= v_today - 7) AS recent_reviewed,
                 round(avg(r.score) FILTER (WHERE r.call_day >= v_today - 7), 1) AS recent_average,
                 count(*) FILTER (WHERE r.state IN ('queued', 'working')) AS waiting,
                 -- Those agent_call_review_retry_failed still puts back.
                 count(*) FILTER (WHERE r.state = 'failed' AND r.call_day >= v_today - 14) AS failed,
                 max(r.call_day) FILTER (WHERE r.state = 'done') AS last_call_day
            FROM agent_call_reviews r
           WHERE r.account_id = v_account
           GROUP BY r.agent_id) s ON s.agent_id = p.user_id
       WHERE p.account_id = v_account AND p.deactivated_at IS NULL
         AND p.account_role::text <> 'bank_guest'
         AND (p.created_at > now() - interval '30 days'
              OR (p.created_at > now() - interval '60 days' AND coalesce(s.reviewed, 0) > 0))
         AND agent_call_review_can_view(v_account, p.user_id)), '[]'::jsonb));
END;
$$;

-- One agent's picked calls, newest first. The call's id only when the
-- caller can open the call; otherwise its time, length and score.
CREATE OR REPLACE FUNCTION public.agent_call_review_calls(p_agent uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid;
BEGIN
  SELECT me.account_id INTO v_account FROM agent_review_me(auth.uid()) me;
  IF v_account IS NULL OR NOT agent_call_review_can_view(v_account, p_agent) THEN
    RAISE EXCEPTION 'not_allowed' USING ERRCODE = '42501';
  END IF;
  RETURN coalesce((
    SELECT jsonb_agg(jsonb_build_object(
             'call_id', CASE WHEN x.can_open THEN x.call_id END,
             'started_at', x.started_at, 'direction', x.direction,
             'talk_seconds', x.talk_seconds, 'state', x.state, 'reason', x.reason,
             'score', x.score, 'reviewed_at', x.reviewed_at, 'can_open', x.can_open,
             -- Both go with the recording (retention, an erasure).
             'has_report', EXISTS (SELECT 1 FROM call_analyses an WHERE an.call_id = x.call_id),
             'has_recording', pbx_recording_playable(x.call_id),
             -- For the player, whose owner and admin can place or lift one.
             'legal_hold', x.can_open AND EXISTS (SELECT 1 FROM call_recordings rec
                                                   WHERE rec.call_id = x.call_id AND rec.legal_hold))
           ORDER BY x.started_at DESC, x.call_id)
      FROM (SELECT r.call_id, r.started_at, c.direction, r.talk_seconds, r.state, r.reason,
                   r.score, r.reviewed_at, pbx_can_view_call(c) AS can_open
              FROM agent_call_reviews r
              JOIN calls c ON c.id = r.call_id AND c.account_id = r.account_id
             WHERE r.account_id = v_account AND r.agent_id = p_agent
             ORDER BY r.started_at DESC, r.call_id
             LIMIT 200) x), '[]'::jsonb);
END;
$$;

-- ------------------------------------------------------------
-- 7. Privileges
-- ------------------------------------------------------------
REVOKE ALL ON FUNCTION
  public.call_transcripts_refuse_erased(),
  public.agent_call_review_set_enabled(boolean),
  public.agent_call_review_retry_failed(),
  public.agent_call_reviews_pick(uuid, timestamptz),
  public.agent_call_reviews_claim(uuid, uuid, timestamptz),
  public.agent_call_reviews_finish(uuid, uuid, text, integer, text, integer, boolean),
  public.agent_call_reviews_note_run(uuid, text),
  public.agent_call_review_can_view(uuid, uuid),
  public.agent_call_review_overview(),
  public.agent_call_review_calls(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.agent_call_review_set_enabled(boolean),
  public.agent_call_review_retry_failed(),
  public.agent_call_review_overview(),
  public.agent_call_review_calls(uuid)
  TO authenticated;
GRANT EXECUTE ON FUNCTION
  public.agent_call_reviews_pick(uuid, timestamptz),
  public.agent_call_reviews_claim(uuid, uuid, timestamptz),
  public.agent_call_reviews_finish(uuid, uuid, text, integer, text, integer, boolean),
  public.agent_call_reviews_note_run(uuid, text)
  TO service_role;

DO $$ BEGIN
  IF to_regclass('public.agent_call_reviews') IS NULL
     OR to_regprocedure('public.agent_call_review_calls(uuid)') IS NULL
     OR to_regprocedure('public.agent_call_reviews_finish(uuid, uuid, text, integer, text, integer, boolean)') IS NULL THEN
    RAISE EXCEPTION '413 did not apply completely';
  END IF;
END $$;

RESET lock_timeout;
