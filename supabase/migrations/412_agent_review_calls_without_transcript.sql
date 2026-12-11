-- ============================================================
-- 412 — agent reviews: a call is reviewable without a transcript
-- (docs/agent-reviews.md).
--
-- Before, a new agent's call was offered for review only once it had a
-- finished transcript, so in a workspace without the speech-to-text
-- service no call was ever offered. Now a call the leader can LISTEN to
-- (a playable recording, pbx_recording_playable) is offered as well; the
-- leader plays it, scores it and adds notes. The AI report still needs
-- the transcript: each call carries `has_transcript`, and the screen
-- offers Analyse only then. The writer (agent_review_create) requires a
-- finished transcript only when the review carries AI text (its words are
-- what an erasure clears); without it, the call's recording must be
-- playable (or its transcript readable): refusal `recording_unavailable`.
-- The list holds 50 calls, those of a minute or more before shorter ones:
-- half of all recordings last about half a minute.
--
-- 403 carries these same two bodies, so re-applying 403 does not undo it.
-- Needs 403. Re-runnable.
-- ============================================================

DO $$
BEGIN
  IF to_regprocedure('public.agent_review_candidates(uuid)') IS NULL THEN
    RAISE EXCEPTION '412 needs 403 (agent reviews): apply it first';
  END IF;
END $$;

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

REVOKE ALL ON FUNCTION
  public.agent_review_create(uuid, uuid, uuid, text, uuid, integer, text, jsonb, jsonb, integer, text)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION
  public.agent_review_create(uuid, uuid, uuid, text, uuid, integer, text, jsonb, jsonb, integer, text)
  TO service_role;
REVOKE ALL ON FUNCTION public.agent_review_candidates(uuid) FROM PUBLIC, anon, service_role;
GRANT EXECUTE ON FUNCTION public.agent_review_candidates(uuid) TO authenticated;
