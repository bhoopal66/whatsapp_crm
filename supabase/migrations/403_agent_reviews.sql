-- ============================================================
-- 403 — agent reviews: a team leader samples a new agent's work
-- (docs/agent-reviews.md).
--
-- A NEW AGENT is any live staff member (not a bank guest) in their first
-- 30 days in the workspace, counted from their profile's created_at.
-- Their team leader (teams.leader_user_id over team_members, 044) picks
-- up to THREE of their conversations from those 30 days, a phone call
-- (calls.user_id; not an internal call between staff) or a WhatsApp chat
-- they wrote in (messages.sender_id),
-- and saves a review: the leader's own score out of 10 and notes, plus,
-- when the leader asked for it, the AI's report on the conversation
-- (the shape of 402's call analysis).
--
-- Who sees reviews: the leader of the agent's team, the reviewer, the
-- HR roles (hr_team_members, 200: any inbox, lead or member) and owners
-- and admins, all of the ACTIVE workspace and live. The agent does not.
--
-- NOBODY DELETES OR CHANGES A REVIEW. No client role is granted any
-- write; a trigger refuses DELETE and TRUNCATE for every role, the
-- owner and the service role included; another refuses any UPDATE
-- except the one below. Reviews have no foreign keys that cascade, so
-- no other delete reaches them.
--
-- The one change: the customer's words. When a customer's data is
-- erased (privacy extension), when the call's transcript goes (the
-- retention period, 357) or when the chat is deleted, the AI report
-- (`insights`, `ai_coaching`), which is made from what the customer
-- said, is set to NULL and `words_removed_at` stamped. The scores, the
-- leader's notes, who reviewed whom and when stay for good.
--
-- Writes: agent_review_create() only, on the service role with the
-- actor named (the app passes the signed-in person; the function checks
-- every rule again). Reads: RLS (agent_review_can_view) for the row,
-- without its two AI columns: those are read only through
-- agent_review_report, by a caller who can open the reviewed call or
-- chat. DEFINER readers serve the screen. Needs 044, 200, 357.
-- Re-runnable.
-- ============================================================

DO $$
BEGIN
  IF to_regclass('public.teams') IS NULL
     OR to_regclass('public.hr_team_members') IS NULL
     OR to_regclass('public.call_transcripts') IS NULL THEN
    RAISE EXCEPTION '403 needs 044 (teams), 200 (hr_team_members) and 357 (call_transcripts)';
  END IF;
END $$;

-- ---------- 1. The table ----------

CREATE TABLE IF NOT EXISTS public.agent_reviews (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id       uuid NOT NULL,
  -- auth user ids; no FK: a review outlives a departed person.
  agent_id         uuid NOT NULL,
  reviewer_id      uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('call', 'chat')),
  call_id          uuid NULL,
  conversation_id  uuid NULL,
  -- The customer, for a privacy erasure; no FK.
  contact_id       uuid NULL,
  -- When the reviewed call or the agent's last message in the chat was.
  happened_at      timestamptz NOT NULL,
  insights         jsonb NULL
                   CHECK (insights IS NULL OR (jsonb_typeof(insights) = 'object' AND pg_column_size(insights) <= 32768)),
  ai_coaching      jsonb NULL
                   CHECK (ai_coaching IS NULL OR (jsonb_typeof(ai_coaching) = 'object' AND pg_column_size(ai_coaching) <= 16384)),
  ai_score         smallint NULL CHECK (ai_score IS NULL OR ai_score BETWEEN 1 AND 10),
  ai_model         text NULL CHECK (ai_model IS NULL OR length(ai_model) <= 100),
  reviewer_score   smallint NOT NULL CHECK (reviewer_score BETWEEN 1 AND 10),
  reviewer_notes   text NOT NULL DEFAULT '' CHECK (length(reviewer_notes) <= 4000),
  words_removed_at timestamptz NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT agent_reviews_target_check CHECK (
    (kind = 'call' AND call_id IS NOT NULL AND conversation_id IS NULL)
    OR (kind = 'chat' AND conversation_id IS NOT NULL AND call_id IS NULL)),
  CONSTRAINT agent_reviews_self_check CHECK (agent_id <> reviewer_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS agent_reviews_one_per_target
  ON public.agent_reviews (account_id, agent_id, coalesce(call_id, conversation_id));
CREATE INDEX IF NOT EXISTS agent_reviews_account_idx
  ON public.agent_reviews (account_id, created_at DESC);
CREATE INDEX IF NOT EXISTS agent_reviews_call_idx
  ON public.agent_reviews (call_id) WHERE call_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_reviews_conversation_idx
  ON public.agent_reviews (conversation_id) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS agent_reviews_contact_idx
  ON public.agent_reviews (account_id, contact_id) WHERE contact_id IS NOT NULL;

ALTER TABLE public.agent_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.agent_reviews FORCE ROW LEVEL SECURITY;
REVOKE ALL ON public.agent_reviews FROM PUBLIC, anon, authenticated, service_role;
-- Every column but the AI report (insights, ai_coaching): that is read
-- only through agent_review_report(), which also asks whether the reader
-- can open the reviewed call or chat. The REVOKE above also takes back
-- the column grants, so a re-run converges.
GRANT SELECT (id, account_id, agent_id, reviewer_id, kind, call_id,
              conversation_id, contact_id, happened_at, ai_score, ai_model,
              reviewer_score, reviewer_notes, words_removed_at, created_at)
  ON public.agent_reviews TO authenticated;
COMMENT ON TABLE public.agent_reviews IS
  'A team leader''s review of a new agent''s conversation (403). Never deleted or changed: only the customer-derived AI text is cleared on erasure or retention.';

-- ---------- 2. Never deleted, never changed ----------

CREATE OR REPLACE FUNCTION public.agent_reviews_refuse_delete()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'agent reviews are never deleted'
    USING ERRCODE = '42501', HINT = 'agent_reviews is append-only (403)';
END;
$$;
DROP TRIGGER IF EXISTS agent_reviews_no_delete ON public.agent_reviews;
CREATE TRIGGER agent_reviews_no_delete BEFORE DELETE ON public.agent_reviews
  FOR EACH ROW EXECUTE FUNCTION public.agent_reviews_refuse_delete();
DROP TRIGGER IF EXISTS agent_reviews_no_truncate ON public.agent_reviews;
CREATE TRIGGER agent_reviews_no_truncate BEFORE TRUNCATE ON public.agent_reviews
  FOR EACH STATEMENT EXECUTE FUNCTION public.agent_reviews_refuse_delete();

-- The only change: the customer-derived AI text to NULL, stamped once.
CREATE OR REPLACE FUNCTION public.agent_reviews_guard_update()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF (NEW.id, NEW.account_id, NEW.agent_id, NEW.reviewer_id, NEW.kind,
      NEW.call_id, NEW.conversation_id, NEW.contact_id, NEW.happened_at,
      NEW.ai_score, NEW.ai_model, NEW.reviewer_score, NEW.reviewer_notes,
      NEW.created_at)
     IS DISTINCT FROM
     (OLD.id, OLD.account_id, OLD.agent_id, OLD.reviewer_id, OLD.kind,
      OLD.call_id, OLD.conversation_id, OLD.contact_id, OLD.happened_at,
      OLD.ai_score, OLD.ai_model, OLD.reviewer_score, OLD.reviewer_notes,
      OLD.created_at)
     OR (NEW.insights IS NOT NULL AND NEW.insights IS DISTINCT FROM OLD.insights)
     OR (NEW.ai_coaching IS NOT NULL AND NEW.ai_coaching IS DISTINCT FROM OLD.ai_coaching)
     OR (OLD.words_removed_at IS NOT NULL AND NEW.words_removed_at IS DISTINCT FROM OLD.words_removed_at)
     OR (OLD.words_removed_at IS NULL AND NEW.words_removed_at IS NOT NULL
         AND (NEW.insights IS NOT NULL OR NEW.ai_coaching IS NOT NULL)) THEN
    RAISE EXCEPTION 'agent reviews are never changed'
      USING ERRCODE = '42501', HINT = 'only the customer-derived AI text is cleared (403)';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS agent_reviews_guard_update ON public.agent_reviews;
CREATE TRIGGER agent_reviews_guard_update BEFORE UPDATE ON public.agent_reviews
  FOR EACH ROW EXECUTE FUNCTION public.agent_reviews_guard_update();

-- Clears the customer-derived AI text of the reviews matching the filter.
-- The one place that clears it. A contact matches the review's copied
-- contact_id AND any review of that contact's chats or calls in the
-- review's workspace: the copy is taken at save time and never corrected
-- (append-only), so after merge_duplicate_contacts (022) moves the chat to
-- the surviving contact, or a call is linked to a contact later, only the
-- chat or the call still names the customer.
CREATE OR REPLACE FUNCTION public.agent_reviews_drop_words(
  p_account uuid, p_call uuid, p_conversation uuid, p_contact uuid)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_n integer;
BEGIN
  UPDATE agent_reviews r
     SET insights = NULL, ai_coaching = NULL, words_removed_at = now()
   WHERE r.words_removed_at IS NULL
     AND (r.insights IS NOT NULL OR r.ai_coaching IS NOT NULL)
     AND (p_account IS NULL OR r.account_id = p_account)
     AND ((p_call IS NOT NULL AND r.call_id = p_call)
       OR (p_conversation IS NOT NULL AND r.conversation_id = p_conversation)
       OR (p_contact IS NOT NULL
           AND (r.contact_id = p_contact
             OR r.conversation_id IN (SELECT cv.id FROM conversations cv
                                       WHERE cv.contact_id = p_contact
                                         AND cv.account_id = r.account_id)
             OR r.call_id IN (SELECT c.id FROM calls c
                               WHERE c.contact_id = p_contact
                                 AND c.account_id = r.account_id))));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;

-- A transcript gone (retention, erasure, a deleted call) takes the words.
CREATE OR REPLACE FUNCTION public.call_transcripts_drop_review_words()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM agent_reviews_drop_words(OLD.account_id, OLD.call_id, NULL, NULL);
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS call_transcripts_drop_review_words ON public.call_transcripts;
CREATE TRIGGER call_transcripts_drop_review_words
  AFTER DELETE ON public.call_transcripts
  FOR EACH ROW EXECUTE FUNCTION public.call_transcripts_drop_review_words();

-- A deleted chat takes the words.
CREATE OR REPLACE FUNCTION public.conversations_drop_review_words()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  PERFORM agent_reviews_drop_words(OLD.account_id, NULL, OLD.id, NULL);
  RETURN OLD;
END;
$$;
DROP TRIGGER IF EXISTS conversations_drop_review_words ON public.conversations;
CREATE TRIGGER conversations_drop_review_words
  AFTER DELETE ON public.conversations
  FOR EACH ROW EXECUTE FUNCTION public.conversations_drop_review_words();

-- ---------- 3. Who is who ----------

-- The caller's live profile in their ACTIVE workspace, or nothing.
CREATE OR REPLACE FUNCTION public.agent_review_me(p_user uuid)
RETURNS TABLE (account_id uuid, account_role text)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p.account_id, p.account_role::text
    FROM profiles p
   WHERE p.user_id = p_user AND p.is_active AND p.deactivated_at IS NULL
     AND p.account_role::text <> 'bank_guest'
   LIMIT 1
$$;

-- Owner, admin, or any HR role (200), live in p_account: sees every review.
CREATE OR REPLACE FUNCTION public.agent_review_sees_all(p_account uuid, p_user uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p_user IS NOT NULL AND p_account IS NOT NULL AND EXISTS (
    SELECT 1 FROM profiles p
     WHERE p.user_id = p_user AND p.account_id = p_account
       AND p.deactivated_at IS NULL
       AND (p.account_role::text IN ('owner', 'admin')
            OR (p.account_role::text IN ('team_leader', 'agent', 'viewer')
                AND EXISTS (SELECT 1 FROM hr_team_members m
                             WHERE m.account_id = p_account AND m.user_id = p_user))))
$$;

-- Does p_user lead the team p_agent is in, in p_account?
CREATE OR REPLACE FUNCTION public.agent_review_leads(p_account uuid, p_user uuid, p_agent uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT p_user IS NOT NULL AND p_agent IS NOT NULL AND EXISTS (
    SELECT 1 FROM teams t
      JOIN team_members tm ON tm.team_id = t.id AND tm.account_id = t.account_id
      JOIN profiles lp ON lp.user_id = p_user AND lp.account_id = t.account_id
     WHERE t.account_id = p_account AND t.leader_user_id = p_user
       AND tm.user_id = p_agent AND tm.user_id <> p_user
       AND lp.deactivated_at IS NULL
       AND lp.account_role::text IN ('owner', 'admin', 'team_leader'))
$$;

-- The RLS rule: the active workspace, never the agent themselves, and
-- the caller sees all, leads the agent's team, or wrote the review.
CREATE OR REPLACE FUNCTION public.agent_review_can_view(p_account uuid, p_agent uuid, p_reviewer uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (SELECT 1 FROM agent_review_me(auth.uid()) me WHERE me.account_id = p_account)
     -- Never the agent reviewed, whatever else they are (an HR role).
     AND p_agent IS DISTINCT FROM auth.uid()
     AND (agent_review_sees_all(p_account, auth.uid())
          OR agent_review_leads(p_account, auth.uid(), p_agent)
          OR p_reviewer = auth.uid())
$$;

DROP POLICY IF EXISTS agent_reviews_select ON public.agent_reviews;
CREATE POLICY agent_reviews_select ON public.agent_reviews
  FOR SELECT TO authenticated
  USING (agent_review_can_view(account_id, agent_id, reviewer_id));

-- Can the caller open this chat? A restatement of the conversations_select
-- policy as last written by 217 (217_conversations_perf.sql): change one,
-- change both. The functions it calls answer for auth.uid(), so inside
-- this DEFINER function they still mean the caller.
CREATE OR REPLACE FUNCTION public.agent_review_can_open_chat(p_conversation uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1 FROM conversations cv
     WHERE cv.id = p_conversation
       AND cv.account_id = (SELECT current_account_id())
       AND ((SELECT current_role_rank()) >= 4
            OR CASE WHEN cv.personal_owner_id IS NULL
                 THEN cv.user_id IN (SELECT contact_visibility_people())
                   OR cv.assigned_agent_id IN (SELECT contact_visibility_people())
                   OR cv.channel_id IN (SELECT personal_number_visible_ids())
                 ELSE cv.personal_owner_id IN (SELECT contact_visibility_people())
               END))
$$;

-- The AI report ({ insights, ai_coaching }) of a review, for a caller who
-- may read the review (the SELECT policy's rule, which also pins the
-- caller's active workspace) AND can open the reviewed call or chat under
-- their own access. NULL otherwise, and NULL when there is no report:
-- never an error, so "not allowed" and "nothing there" look the same.
CREATE OR REPLACE FUNCTION public.agent_review_report(p_review uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object('insights', r.insights, 'ai_coaching', r.ai_coaching)
    FROM agent_reviews r
   WHERE r.id = p_review
     AND (r.insights IS NOT NULL OR r.ai_coaching IS NOT NULL)
     AND agent_review_can_view(r.account_id, r.agent_id, r.reviewer_id)
     AND CASE r.kind
           WHEN 'call' THEN EXISTS (
             SELECT 1 FROM calls c
              WHERE c.id = r.call_id AND c.account_id = r.account_id
                AND pbx_can_view_call(c))
           WHEN 'chat' THEN EXISTS (
             SELECT 1 FROM conversations cv
              WHERE cv.id = r.conversation_id AND cv.account_id = r.account_id)
             AND agent_review_can_open_chat(r.conversation_id)
           ELSE false
         END
$$;

-- ---------- 4. The screen's readers (as the caller) ----------

-- { can_review, sees_all }: what the screen offers this person.
CREATE OR REPLACE FUNCTION public.agent_review_access()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT jsonb_build_object(
    'can_review', coalesce((
      SELECT me.account_role IN ('owner', 'admin', 'team_leader')
             AND EXISTS (SELECT 1 FROM teams t
                          WHERE t.account_id = me.account_id AND t.leader_user_id = auth.uid())
        FROM agent_review_me(auth.uid()) me), false),
    'sees_all', coalesce((
      SELECT agent_review_sees_all(me.account_id, auth.uid())
        FROM agent_review_me(auth.uid()) me), false))
$$;

-- The new agents the caller may see: those in the teams they lead, or
-- every one for owners, admins and HR. With their window and count.
CREATE OR REPLACE FUNCTION public.agent_review_new_agents()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  WITH me AS (SELECT * FROM agent_review_me(auth.uid()))
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'user_id', p.user_id,
           'name', p.full_name,
           'role', p.account_role::text,
           'joined_at', p.created_at,
           'window_ends_at', p.created_at + interval '30 days',
           'reviews', (SELECT count(*) FROM agent_reviews r
                        WHERE r.account_id = p.account_id AND r.agent_id = p.user_id),
           'can_review', agent_review_leads(p.account_id, auth.uid(), p.user_id))
         ORDER BY p.created_at DESC), '[]'::jsonb)
    FROM me
    JOIN profiles p ON p.account_id = me.account_id
   WHERE p.deactivated_at IS NULL
     AND p.account_role::text <> 'bank_guest'
     AND p.user_id <> auth.uid()
     AND p.created_at > now() - interval '30 days'
     AND (agent_review_sees_all(me.account_id, auth.uid())
          OR agent_review_leads(me.account_id, auth.uid(), p.user_id))
$$;

-- A new agent's conversations from their first 30 days that the caller
-- (their team leader) may pick: calls with a playable recording or a
-- finished transcript (412; this body is also 412's, so re-applying this
-- file never undoes it), and chats they wrote in. Not yet reviewed; newest first; no text.
CREATE OR REPLACE FUNCTION public.agent_review_candidates(p_agent uuid)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_account uuid;
  v_from timestamptz;
BEGIN
  SELECT me.account_id INTO v_account FROM agent_review_me(auth.uid()) me;
  IF v_account IS NULL OR NOT agent_review_leads(v_account, auth.uid(), p_agent) THEN
    RAISE EXCEPTION 'not_team_leader' USING ERRCODE = '42501';
  END IF;
  SELECT p.created_at INTO v_from FROM profiles p
   WHERE p.account_id = v_account AND p.user_id = p_agent AND p.deactivated_at IS NULL
     AND p.created_at > now() - interval '30 days';
  IF v_from IS NULL THEN
    RAISE EXCEPTION 'not_new_agent' USING ERRCODE = '22023';
  END IF;
  RETURN jsonb_build_object(
    'calls', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', c.id, 'happened_at', c.started_at, 'direction', c.direction,
               'talk_seconds', c.talk_seconds, 'status', c.status,
               'recording_state', c.recording_state,
               'has_transcript', c.has_transcript) ORDER BY c.started_at DESC)
        -- A call the leader can listen to (a playable recording) or read (a
        -- finished transcript), 412: the AI report needs the transcript, a
        -- review does not.
        FROM (SELECT y.*
                FROM (SELECT c.*, c AS call_row,
                             EXISTS (SELECT 1 FROM call_transcripts t
                                      WHERE t.call_id = c.id AND t.account_id = c.account_id
                                        AND t.status = 'done') AS has_transcript,
                             coalesce(c.talk_seconds, 0) >= 60 AS a_minute
                        FROM calls c
                       WHERE c.account_id = v_account AND c.user_id = p_agent
                         AND c.direction <> 'internal'
                         AND (pbx_recording_playable(c.id)
                              OR EXISTS (SELECT 1 FROM call_transcripts t
                                          WHERE t.call_id = c.id AND t.account_id = c.account_id
                                            AND t.status = 'done'))
                         AND c.started_at >= v_from AND c.started_at < v_from + interval '30 days'
                         AND NOT EXISTS (SELECT 1 FROM agent_reviews r
                                          WHERE r.account_id = v_account AND r.agent_id = p_agent
                                            AND r.call_id = c.id)
                       -- Calls of a minute or more first: most recordings are
                       -- shorter, and the newest of those alone would fill the
                       -- list. OFFSET 0 keeps the sort below the next question,
                       -- which takes about 3 ms a call: it is asked until 50
                       -- pass, not for an agent's thousands of calls.
                       ORDER BY a_minute DESC, c.started_at DESC
                      OFFSET 0) y
               -- Only what the leader could open, before the LIMIT.
               WHERE pbx_can_view_call(y.call_row)
               ORDER BY y.a_minute DESC, y.started_at DESC
               LIMIT 50) c), '[]'::jsonb),
    'chats', coalesce((
      SELECT jsonb_agg(jsonb_build_object(
               'id', x.conversation_id, 'happened_at', x.last_at,
               'agent_messages', x.n) ORDER BY x.last_at DESC)
        FROM (SELECT y.*
                FROM (SELECT m.conversation_id, max(m.created_at) AS last_at, count(*) AS n
                        FROM messages m
                        JOIN conversations cv ON cv.id = m.conversation_id AND cv.account_id = v_account
                       WHERE m.sender_id = p_agent
                         AND m.created_at >= v_from AND m.created_at < v_from + interval '30 days'
                         AND NOT EXISTS (SELECT 1 FROM agent_reviews r
                                          WHERE r.account_id = v_account AND r.agent_id = p_agent
                                            AND r.conversation_id = m.conversation_id)
                       GROUP BY m.conversation_id
                       ORDER BY last_at DESC
                      OFFSET 0) y
               -- Only what the leader could open (e.g. not another person's
               -- personal chat the agent wrote in), once per chat, before
               -- the LIMIT, and asked only until 50 pass, as for the calls.
               WHERE agent_review_can_open_chat(y.conversation_id)
               ORDER BY y.last_at DESC
               LIMIT 50) x), '[]'::jsonb),
    'window_starts_at', v_from,
    'reviews', (SELECT count(*) FROM agent_reviews r
                 WHERE r.account_id = v_account AND r.agent_id = p_agent));
END;
$$;

-- ---------- 5. The one writer ----------

-- Service role only: the app names the signed-in person (p_actor) and
-- their active workspace; every rule is checked here again.
CREATE OR REPLACE FUNCTION public.agent_review_create(
  p_actor uuid, p_account uuid, p_agent uuid, p_kind text, p_target uuid,
  p_reviewer_score integer, p_notes text,
  p_insights jsonb, p_ai_coaching jsonb, p_ai_score integer, p_ai_model text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_from timestamptz;
  v_contact uuid;
  v_happened timestamptz;
  v_id uuid;
BEGIN
  IF NOT EXISTS (SELECT 1 FROM agent_review_me(p_actor) me WHERE me.account_id = p_account) THEN
    RAISE EXCEPTION 'not_team_leader' USING ERRCODE = '42501';
  END IF;
  IF NOT agent_review_leads(p_account, p_actor, p_agent) THEN
    RAISE EXCEPTION 'not_team_leader' USING ERRCODE = '42501';
  END IF;
  IF p_reviewer_score IS NULL OR p_reviewer_score NOT BETWEEN 1 AND 10 THEN
    RAISE EXCEPTION 'bad_score' USING ERRCODE = '22023';
  END IF;
  IF p_kind NOT IN ('call', 'chat') OR p_target IS NULL THEN
    RAISE EXCEPTION 'bad_target' USING ERRCODE = '22023';
  END IF;

  -- One writer per agent at a time: the cap of three holds under races.
  PERFORM pg_advisory_xact_lock(hashtext('agent_review:' || p_account::text || ':' || p_agent::text));

  SELECT p.created_at INTO v_from FROM profiles p
   WHERE p.account_id = p_account AND p.user_id = p_agent AND p.deactivated_at IS NULL
     AND p.account_role::text <> 'bank_guest'
     AND p.created_at > now() - interval '30 days';
  IF v_from IS NULL THEN
    RAISE EXCEPTION 'not_new_agent' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(*) FROM agent_reviews r
       WHERE r.account_id = p_account AND r.agent_id = p_agent) >= 3 THEN
    RAISE EXCEPTION 'quota_reached' USING ERRCODE = '22023';
  END IF;

  IF p_kind = 'call' THEN
    SELECT c.contact_id, c.started_at INTO v_contact, v_happened
      FROM calls c
     WHERE c.id = p_target AND c.account_id = p_account AND c.user_id = p_agent
       AND c.direction <> 'internal'
       AND c.started_at >= v_from AND c.started_at < v_from + interval '30 days';
  ELSE
    -- A chat deleted before this point is not found (not_agents_conversation).
    -- KEY SHARE holds off a delete until this commits, so the delete's
    -- conversations_drop_review_words sees this review and clears it; it
    -- does not block the chat's ordinary updates.
    SELECT cv.contact_id, (SELECT max(m.created_at) FROM messages m
                             WHERE m.conversation_id = cv.id AND m.sender_id = p_agent
                               AND m.created_at >= v_from
                               AND m.created_at < v_from + interval '30 days')
      INTO v_contact, v_happened
      FROM conversations cv
     WHERE cv.id = p_target AND cv.account_id = p_account
       FOR KEY SHARE OF cv;
  END IF;
  IF v_happened IS NULL THEN
    RAISE EXCEPTION 'not_agents_conversation' USING ERRCODE = '22023';
  END IF;
  -- A call's AI text is made from its transcript, and only the
  -- transcript's delete (call_transcripts_drop_review_words) ever clears
  -- it. So the transcript must still hold its words: the row the candidate
  -- list offers (status 'done', which 357's done check ties to a body),
  -- not deleted by retention, an erasure or the call's delete. Saved
  -- after that delete, nothing would clear the words again. SHARE holds
  -- off a delete or a new body until this commits.
  -- Without AI text (412) there are no words to clear: the leader listened
  -- to the call, so its recording must be playable now, or its transcript
  -- readable.
  IF p_kind = 'call'
     AND (p_insights IS NOT NULL OR p_ai_coaching IS NOT NULL OR p_ai_score IS NOT NULL) THEN
    PERFORM 1 FROM call_transcripts t
     WHERE t.call_id = p_target AND t.account_id = p_account
       AND t.status = 'done' AND t.body IS NOT NULL
       FOR SHARE OF t;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'transcript_gone' USING ERRCODE = '22023';
    END IF;
  ELSIF p_kind = 'call' THEN
    IF NOT pbx_recording_playable(p_target)
       AND NOT EXISTS (SELECT 1 FROM call_transcripts t
                        WHERE t.call_id = p_target AND t.account_id = p_account
                          AND t.status = 'done' AND t.body IS NOT NULL) THEN
      RAISE EXCEPTION 'recording_unavailable' USING ERRCODE = '22023';
    END IF;
  END IF;

  BEGIN
    INSERT INTO agent_reviews (account_id, agent_id, reviewer_id, kind, call_id,
                               conversation_id, contact_id, happened_at, insights,
                               ai_coaching, ai_score, ai_model, reviewer_score, reviewer_notes)
    VALUES (p_account, p_agent, p_actor, p_kind,
            CASE WHEN p_kind = 'call' THEN p_target END,
            CASE WHEN p_kind = 'chat' THEN p_target END,
            v_contact, v_happened, p_insights,
            CASE WHEN p_ai_score IS NULL THEN NULL ELSE p_ai_coaching END,
            p_ai_score, left(p_ai_model, 100), p_reviewer_score,
            left(coalesce(p_notes, ''), 4000))
    RETURNING id INTO v_id;
  EXCEPTION WHEN unique_violation THEN
    RAISE EXCEPTION 'already_reviewed' USING ERRCODE = '23505';
  END;
  RETURN v_id;
END;
$$;

-- ---------- 6. A customer's export and erasure ----------

-- A review is the customer's when its copied contact_id names them, or
-- its chat or call belongs to them now (the same match as
-- agent_reviews_drop_words: a merge or a later link leaves the copy
-- behind).
CREATE OR REPLACE FUNCTION public.privacy_agent_reviews_export(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'kind', r.kind, 'happened_at', r.happened_at, 'insights', r.insights)
           ORDER BY r.happened_at), '[]'::jsonb)
    FROM public.agent_reviews r
   WHERE r.account_id = p_account AND r.insights IS NOT NULL
     AND (r.contact_id = p_contact
       OR r.conversation_id IN (SELECT cv.id FROM public.conversations cv
                                 WHERE cv.contact_id = p_contact AND cv.account_id = p_account)
       OR r.call_id IN (SELECT c.id FROM public.calls c
                         WHERE c.contact_id = p_contact AND c.account_id = p_account))
$$;

CREATE OR REPLACE FUNCTION public.privacy_agent_reviews_erase(p_account uuid, p_contact uuid)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_n integer := 0;
BEGIN
  -- The customer's words only; the review itself stays (see the header).
  -- Never without a workspace: a NULL one would match every workspace.
  IF p_account IS NOT NULL AND p_contact IS NOT NULL THEN
    v_n := public.agent_reviews_drop_words(p_account, NULL, NULL, p_contact);
  END IF;
  RETURN jsonb_build_object('counts', jsonb_build_object('agent_reviews', v_n), 'objects', '[]'::jsonb);
END;
$$;

INSERT INTO public.privacy_extensions (name, export_fn, erase_fn, added_in)
VALUES ('agent_reviews', 'privacy_agent_reviews_export', 'privacy_agent_reviews_erase', '403')
ON CONFLICT (name) DO UPDATE SET export_fn = excluded.export_fn, erase_fn = excluded.erase_fn;

-- ---------- 6b. An index for the candidate list's chat scan ----------

-- agent_review_candidates reads one agent's messages of a 30-day window
-- (sender_id, created_at); without this it scans every workspace's
-- messages. messages is the busiest table, so the index is built
-- CONCURRENTLY (no write lock), as 382 does: a top-level statement, never
-- inside a DO block or a transaction.
-- No lock timeout for this one statement: CONCURRENTLY waits out every
-- transaction older than it, and a 5 s timeout cancels that wait, leaving
-- an INVALID index behind. '5s' again after it, not RESET (RESET returns
-- to the session default, which a PGOPTIONS of 5 s would make the same).
SET lock_timeout = 0;
CREATE INDEX CONCURRENTLY IF NOT EXISTS messages_sender_created_idx
  ON public.messages (sender_id, created_at)
  WHERE sender_id IS NOT NULL;
SET lock_timeout = '5s';

DO $$ BEGIN
  IF to_regclass('public.messages_sender_created_idx') IS NULL THEN
    RAISE EXCEPTION '403 did not apply completely: messages_sender_created_idx is missing';
  END IF;
  -- An interrupted CONCURRENTLY build leaves an INVALID index, which IF
  -- NOT EXISTS skipped on this run: no lookup would use it.
  IF NOT (SELECT i.indisvalid FROM pg_catalog.pg_index i
           WHERE i.indexrelid = 'public.messages_sender_created_idx'::regclass) THEN
    RAISE EXCEPTION '403: messages_sender_created_idx is INVALID (an interrupted build): DROP INDEX CONCURRENTLY IF EXISTS public.messages_sender_created_idx; (never a plain DROP: it locks messages) then apply 403 again';
  END IF;
END $$;
SET lock_timeout = '5s';

-- ---------- 7. Privileges ----------

REVOKE ALL ON FUNCTION
  public.agent_reviews_refuse_delete(),
  public.agent_reviews_guard_update(),
  public.agent_reviews_drop_words(uuid, uuid, uuid, uuid),
  public.call_transcripts_drop_review_words(),
  public.conversations_drop_review_words(),
  public.agent_review_me(uuid),
  public.agent_review_sees_all(uuid, uuid),
  public.agent_review_leads(uuid, uuid, uuid),
  public.agent_review_can_view(uuid, uuid, uuid),
  public.agent_review_can_open_chat(uuid),
  public.agent_review_report(uuid),
  public.agent_review_access(),
  public.agent_review_new_agents(),
  public.agent_review_candidates(uuid),
  public.agent_review_create(uuid, uuid, uuid, text, uuid, integer, text, jsonb, jsonb, integer, text),
  public.privacy_agent_reviews_export(uuid, uuid),
  public.privacy_agent_reviews_erase(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
-- The RLS predicate runs as the reader.
GRANT EXECUTE ON FUNCTION public.agent_review_can_view(uuid, uuid, uuid) TO authenticated;
GRANT EXECUTE ON FUNCTION
  public.agent_review_can_open_chat(uuid),
  public.agent_review_report(uuid),
  public.agent_review_access(),
  public.agent_review_new_agents(),
  public.agent_review_candidates(uuid)
  TO authenticated;
GRANT EXECUTE ON FUNCTION
  public.agent_review_create(uuid, uuid, uuid, text, uuid, integer, text, jsonb, jsonb, integer, text),
  public.privacy_agent_reviews_export(uuid, uuid),
  public.privacy_agent_reviews_erase(uuid, uuid)
  TO service_role;
