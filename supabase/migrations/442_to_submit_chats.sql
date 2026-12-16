-- ============================================================
-- 442_to_submit_chats.sql: the chats behind the To submit summaries
--
-- 438 sends coordinators and chosen people one WhatsApp summary a day of
-- the cases that stay in To submit, by company name only. This adds:
--
--   a link per case    the claim says, for the person the summary goes
--                      to, where a link may lead: the submission group
--                      they can read, else the customer's chat they can
--                      see, else the case. Worked out only for the row
--                      handed out: the claim runs every minute.
--   a line in the chat staff_alert_to_submit_sent, called after a summary
--                      went out, keeps which cases it named (ids and
--                      times, never a name) and writes a
--                      'to_submit_reminder' note into each customer chat:
--                      one per chat, case and day, however many people
--                      were reminded. A note is a conversation_events row
--                      (061): never sent, never a message, seen by whoever
--                      sees the chat, and the chat is not bumped.
--                      to_submit_reminders reads the same for the group
--                      chat and the case page, as far back as 415 keeps
--                      its log (90 days).
--   own wording        one text per step, NULL for the built-in one, saved
--                      by owners and admins. It leaves updated_at alone:
--                      the claim skips a day whose settings changed after
--                      the send time, and new words are no such change.
--
-- private.to_submit_audience and staff_alert_to_submit_claim are 438's
-- with those additions only. staff_alert_to_submit_get is unchanged: it
-- returns the whole settings row, so the two texts too.
--
-- The staff ids in such a note stay out of a customer's data export
-- (221's privacy_strip, restated here and there).
--
-- Needs 136, 153, 173, 221, 241, 356 and 438. Apply as a superuser or a
-- BYPASSRLS role, after 438 and before the new build is started;
-- re-applying 438 needs 442 again. Safe to run twice.
-- Asserted by supabase/ci/verify-to-submit-chats.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_roles r
     WHERE r.rolname = current_user AND (r.rolsuper OR r.rolbypassrls)
  ) THEN
    RAISE EXCEPTION '442 must be applied by a superuser or a BYPASSRLS role';
  END IF;
  IF to_regclass('public.staff_alert_to_submit') IS NULL
     OR to_regprocedure('private.to_submit_cases(uuid)') IS NULL
     OR to_regprocedure('public.staff_alert_to_submit_claim(uuid,uuid,timestamptz)') IS NULL
     OR to_regprocedure('public.conversations_attention_close_clear()') IS NULL
     OR to_regprocedure('public.privacy_strip(jsonb)') IS NULL
     OR to_regprocedure('public.conversation_note_user_can_see(uuid,uuid)') IS NULL
     OR to_regprocedure('public.sg_can_read(uuid,uuid,timestamptz,integer)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'submission_groups'
                       AND column_name = 'wa_mode')
     OR NOT EXISTS (SELECT 1 FROM information_schema.columns
                     WHERE table_schema = 'public' AND table_name = 'cases'
                       AND column_name = 'ref_number') THEN
    RAISE EXCEPTION '442 needs 136, 153, 173, 221, 241, 356 and 438';
  END IF;
END $$;

-- ---------- 1. The wording of each step ----------

ALTER TABLE public.staff_alert_to_submit ADD COLUMN IF NOT EXISTS coordinator_text text NULL;
ALTER TABLE public.staff_alert_to_submit ADD COLUMN IF NOT EXISTS people_text text NULL;

DO $$
DECLARE
  v_col text;
BEGIN
  FOREACH v_col IN ARRAY '{coordinator_text,people_text}'::text[] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM pg_constraint
       WHERE conname = 'staff_alert_to_submit_' || v_col || '_check'
         AND conrelid = 'public.staff_alert_to_submit'::regclass
    ) THEN
      EXECUTE format(
        'ALTER TABLE public.staff_alert_to_submit ADD CONSTRAINT %I CHECK (
           %2$I IS NULL OR (char_length(%2$I) BETWEEN 1 AND 2000 AND strpos(%2$I, ''{cases}'') > 0))',
        'staff_alert_to_submit_' || v_col || '_check', v_col);
    END IF;
  END LOOP;
END $$;

COMMENT ON COLUMN public.staff_alert_to_submit.coordinator_text IS
  'The workspace''s own wording of the coordinators'' summary, with {cases} where the list goes; NULL for the built-in one. Migration 442.';
COMMENT ON COLUMN public.staff_alert_to_submit.people_text IS
  'The workspace''s own wording of the chosen people''s summary, with {cases} where the list goes; NULL for the built-in one. Migration 442.';

-- ---------- 2. The cases a summary named ----------

ALTER TABLE public.staff_alert_sends ADD COLUMN IF NOT EXISTS cases jsonb NULL;

COMMENT ON COLUMN public.staff_alert_sends.cases IS
  'The cases a To submit summary that went out named: [{id, since}], ids and times only, never a customer''s name. Written by staff_alert_to_submit_sent (442).';

CREATE INDEX IF NOT EXISTS staff_alert_sends_cases_idx
  ON public.staff_alert_sends USING gin (cases jsonb_path_ops)
  WHERE cases IS NOT NULL;

-- ---------- 3. The line in the chat ----------

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
     WHERE conname = 'conversation_events_kind_check'
       AND conrelid = 'public.conversation_events'::regclass
       AND pg_get_constraintdef(oid) LIKE '%to_submit_reminder%'
  ) THEN
    ALTER TABLE public.conversation_events
      DROP CONSTRAINT IF EXISTS conversation_events_kind_check;
    ALTER TABLE public.conversation_events
      ADD CONSTRAINT conversation_events_kind_check
      CHECK (kind IN ('channel_switched', 'chat_tag_auto',
                      'insight_attention_set', 'insight_attention_cleared',
                      'to_submit_reminder'));
  END IF;
END
$$;

COMMENT ON COLUMN public.conversation_events.details IS
  'Kind-specific data: chat_tag_auto = {chat_tag_id, chat_sub_tag_id, p} (147); insight_attention_set = {reason, …} written by the server; insight_attention_cleared = {how: closed | reply | handled, reason} (153); to_submit_reminder = {case_id, ref, bank, since, day, people: [user ids]}, no customer name (442); NULL for channel_switched.';

-- One line per chat, case and workspace day.
CREATE UNIQUE INDEX IF NOT EXISTS conversation_events_to_submit_once_idx
  ON public.conversation_events (conversation_id, (details->>'case_id'), (details->>'day'))
  WHERE kind = 'to_submit_reminder';

-- ---------- 4. Who hears of which cases: 438's, with the case's id ----------

CREATE OR REPLACE FUNCTION private.to_submit_audience(p_s public.staff_alert_to_submit, p_at timestamptz)
RETURNS TABLE (automation text, user_id uuid, full_name text, phone text, cases jsonb)
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  WITH c AS MATERIALIZED (
    SELECT * FROM private.to_submit_cases(p_s.account_id)
  ),
  due AS (
    SELECT 'to_submit_coordinators' AS automation, k.user_id, c.*
      FROM c
      CROSS JOIN LATERAL public.sg_bank_coordinators(p_s.account_id, c.bank_code) k
     WHERE p_s.coordinator_message
       AND c.since < p_at - make_interval(hours => p_s.coordinator_hours)
    UNION ALL
    SELECT 'to_submit_people', p.user_id, c.*
      FROM c
      CROSS JOIN unnest(p_s.people_ids) AS p(user_id)
     WHERE c.since < p_at - make_interval(hours => p_s.people_days * 24)
  )
  SELECT d.automation, d.user_id, m.full_name,
         CASE d.automation
           WHEN 'to_submit_people' THEN coalesce(mw.phone, cp.phone)
           ELSE coalesce(cp.phone, mw.phone)
         END,
         jsonb_agg(jsonb_build_object('id', d.case_id, 'company', d.company, 'bank', d.bank_name, 'since', d.since)
                   ORDER BY d.since, d.case_id)
    FROM due d
    JOIN public.profiles m
      ON m.account_id = p_s.account_id AND m.user_id = d.user_id
     AND m.deactivated_at IS NULL AND m.account_role::text <> 'bank_guest'
    LEFT JOIN public.coordinator_phones cp
      ON cp.account_id = p_s.account_id AND cp.user_id = d.user_id
    LEFT JOIN public.member_whatsapp_numbers mw
      ON mw.account_id = p_s.account_id AND mw.user_id = d.user_id
   GROUP BY d.automation, d.user_id, m.full_name, cp.phone, mw.phone
$$;

REVOKE ALL ON FUNCTION private.to_submit_audience(public.staff_alert_to_submit, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;

-- The cases of one summary with what its links need, in the same order:
-- the case's number, the contact's name when it is not the company's, and
-- where a link leads p_user: a group they cannot read would open to
-- nothing, and so would a chat they cannot see.
CREATE OR REPLACE FUNCTION private.to_submit_case_links(p_cases jsonb, p_user uuid)
RETURNS jsonb
LANGUAGE sql
STABLE
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_agg(e.x || jsonb_build_object(
           'ref', c.ref_number,
           'contact', CASE WHEN lower(btrim(ct.name)) IS DISTINCT FROM lower(btrim(e.x->>'company'))
                           THEN nullif(btrim(ct.name), '') END,
           'open', CASE
             WHEN g.status = 'ACTIVE' AND g.wa_mode = 'group' AND g.wa_group_id IS NOT NULL
                  AND public.sg_can_read(g.id, p_user) THEN 'group'
             WHEN EXISTS (SELECT 1 FROM public.conversations v
                           WHERE v.contact_id = ct.id AND v.account_id = c.account_id
                             AND public.conversation_note_user_can_see(p_user, v.id)) THEN 'chat'
             ELSE 'case' END)
         ORDER BY e.ord), '[]'::jsonb)
    FROM jsonb_array_elements(p_cases) WITH ORDINALITY AS e(x, ord)
    LEFT JOIN public.cases c ON c.id = (e.x->>'id')::uuid
    LEFT JOIN public.submission_groups g ON g.id = c.group_id
    LEFT JOIN public.contacts ct ON ct.id = coalesce(c.contact_id, g.contact_id)
$$;

REVOKE ALL ON FUNCTION private.to_submit_case_links(jsonb, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- ---------- 5. Claiming a summary: 438's, with the links and the wording ----------

CREATE OR REPLACE FUNCTION public.staff_alert_to_submit_claim(
  p_account uuid DEFAULT NULL, p_requested_by uuid DEFAULT NULL, p_now timestamptz DEFAULT now())
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s       public.staff_alert_to_submit;
  a       record;
  v_tz    text;
  v_local timestamp;
  v_at    timestamptz;
  v_id    uuid;
BEGIN
  p_now := coalesce(p_now, now());
  FOR s IN
    SELECT * FROM public.staff_alert_to_submit x
     WHERE x.enabled AND (p_account IS NULL OR x.account_id = p_account)
     ORDER BY x.account_id
  LOOP
    v_tz := private.staff_alert_tz(s.account_id);
    v_local := p_now AT TIME ZONE v_tz;
    v_at := p_now;
    IF p_account IS NULL THEN
      v_at := (v_local::date + s.send_time) AT TIME ZONE v_tz;
      -- Switched on or changed after today's time: from the next day on.
      CONTINUE WHEN NOT extract(isodow FROM v_local)::smallint = ANY (s.days)
                 OR p_now < v_at
                 OR p_now >= v_at + interval '3 hours'
                 OR s.updated_at > v_at;
    END IF;

    FOR a IN SELECT * FROM private.to_submit_audience(s, v_at) LOOP
      v_id := NULL;
      INSERT INTO public.staff_alert_sends AS x
        (account_id, automation, rule_name, user_id, requested_by, local_date, observed_count,
         status, attempts, claimed_at, error)
      VALUES
        (s.account_id, a.automation,
         'To submit: over ' || CASE a.automation WHEN 'to_submit_people' THEN s.people_days || ' days'
                                                 ELSE s.coordinator_hours || ' hours' END,
         a.user_id, p_requested_by, v_local::date, jsonb_array_length(a.cases),
         CASE WHEN a.phone IS NULL THEN 'skipped' ELSE 'sending' END,
         CASE WHEN a.phone IS NULL THEN 0 ELSE 1 END,
         CASE WHEN a.phone IS NULL THEN NULL ELSE p_now END,
         CASE WHEN a.phone IS NULL THEN 'no_number' END)
      ON CONFLICT (account_id, automation, user_id, local_date) WHERE automation IS NOT NULL
      DO UPDATE
        SET status = 'sending', attempts = x.attempts + 1, claimed_at = excluded.claimed_at, error = NULL,
            rule_name = excluded.rule_name, observed_count = excluded.observed_count,
            requested_by = coalesce(excluded.requested_by, x.requested_by)
        WHERE excluded.status = 'sending'
          AND x.status IN ('failed', 'skipped')
          -- No number, or a code of NOTHING_SENT (to-submit-run.ts).
          AND split_part(x.error, ':', 1) = ANY
              ('{no_number,number_disconnected,number_daily_limit,gateway_refused}')
          AND coalesce(x.claimed_at, '-infinity') < p_now
          AND (p_account IS NOT NULL
               OR (x.attempts < 3 AND coalesce(x.claimed_at, '-infinity') <= p_now - interval '1 hour'))
      RETURNING x.id INTO v_id;

      IF v_id IS NOT NULL AND a.phone IS NOT NULL THEN
        RETURN jsonb_build_object(
          'send_id', v_id, 'account_id', s.account_id, 'automation', a.automation,
          'over', CASE a.automation WHEN 'to_submit_people' THEN s.people_days ELSE s.coordinator_hours END,
          'full_name', a.full_name, 'phone', a.phone, 'cases', private.to_submit_case_links(a.cases, a.user_id),
          'text', CASE a.automation WHEN 'to_submit_people' THEN s.people_text ELSE s.coordinator_text END);
      END IF;
    END LOOP;
  END LOOP;
  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_to_submit_claim(uuid, uuid, timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_to_submit_claim(uuid, uuid, timestamptz) TO service_role;

COMMENT ON FUNCTION public.staff_alert_to_submit_claim(uuid, uuid, timestamptz) IS
  'The next summary of cases in To submit to send, marked sending, or NULL. No account: the cron, every workspace whose time has come; an account: an admin''s Send now. Each case says where its link leads this person; text is the workspace''s own wording or null. Service role only. Migrations 438, 442.';

-- ---------- 6. After it went out ----------

-- Keeps the cases a sent summary named and writes the line into every
-- chat of their customers, company and personal alike. A second person's
-- summary that day joins the line. Returns how many chats have one; 0 for
-- a row that is not a sent summary. A repeat changes nothing.
CREATE OR REPLACE FUNCTION public.staff_alert_to_submit_sent(p_send_id uuid, p_cases jsonb)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  s       public.staff_alert_sends;
  v_chats integer;
BEGIN
  UPDATE public.staff_alert_sends x
     -- Only these two keys, whatever else the caller passed.
     SET cases = (SELECT coalesce(jsonb_agg(jsonb_build_object('id', e.c->'id', 'since', e.c->'since')
                                            ORDER BY e.ord), '[]'::jsonb)
                    FROM jsonb_array_elements(p_cases) WITH ORDINALITY AS e(c, ord))
   WHERE x.id = p_send_id AND x.automation IS NOT NULL AND x.status = 'sent'
  RETURNING * INTO s;
  IF s.id IS NULL THEN
    RETURN 0;
  END IF;

  WITH line AS (
    SELECT DISTINCT ON (v.id, c.id)
           v.id AS conversation_id, c.id AS case_id, c.ref_number,
           coalesce(b.name, c.bank_code, '') AS bank, e.c->'since' AS since
      FROM jsonb_array_elements(s.cases) WITH ORDINALITY AS e(c, ord)
      JOIN public.cases c ON c.id = (e.c->>'id')::uuid AND c.account_id = s.account_id
      LEFT JOIN public.submission_groups g ON g.id = c.group_id
      JOIN public.conversations v
        ON v.contact_id = coalesce(c.contact_id, g.contact_id) AND v.account_id = s.account_id
      LEFT JOIN public.case_banks b ON b.account_id = c.account_id AND b.code = c.bank_code
     ORDER BY v.id, c.id, e.ord
  ),
  written AS (
    INSERT INTO public.conversation_events AS x
      (account_id, conversation_id, kind, actor_user_id, details)
    SELECT s.account_id, l.conversation_id, 'to_submit_reminder', NULL,
           jsonb_build_object('case_id', l.case_id, 'ref', l.ref_number, 'bank', l.bank,
                              'since', l.since, 'day', s.local_date,
                              'people', jsonb_build_array(s.user_id))
      FROM line l
     ORDER BY l.conversation_id, l.case_id
    ON CONFLICT (conversation_id, (details->>'case_id'), (details->>'day'))
      WHERE kind = 'to_submit_reminder'
    DO UPDATE
      SET details = jsonb_set(x.details, '{people}', (x.details->'people') || (excluded.details->'people'))
      WHERE NOT (x.details->'people') @> (excluded.details->'people')
  )
  SELECT count(DISTINCT l.conversation_id) INTO v_chats FROM line l;
  RETURN v_chats;
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_to_submit_sent(uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_to_submit_sent(uuid, jsonb) TO service_role;

COMMENT ON FUNCTION public.staff_alert_to_submit_sent(uuid, jsonb) IS
  'After a To submit summary went out: keeps the cases it named ([{id, since}]) and writes one to_submit_reminder line per chat, case and day, adding the person to a line that exists. Returns how many chats have a line. Service role only. Migration 442.';

-- The days the case of a submission group was in a summary that went out,
-- oldest first: when the first one left, and who got one, in that order.
CREATE OR REPLACE FUNCTION public.to_submit_reminders(p_account uuid, p_group uuid)
RETURNS TABLE (day date, at timestamptz, since timestamptz, people uuid[])
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  WITH named AS (
    -- Once per person and day: somebody can be in both steps.
    SELECT DISTINCT ON (x.local_date, x.user_id)
           x.local_date, x.user_id, x.id, x.sent_at,
           (SELECT (e.c->>'since')::timestamptz
              FROM jsonb_array_elements(x.cases) AS e(c)
             WHERE e.c->>'id' = k.id::text LIMIT 1) AS since
      FROM public.cases k
      JOIN public.staff_alert_sends x
        ON x.account_id = k.account_id AND x.status = 'sent'
       AND x.cases @> jsonb_build_array(jsonb_build_object('id', k.id))
     WHERE k.account_id = p_account AND k.group_id = p_group
     ORDER BY x.local_date, x.user_id, x.sent_at, x.id
  )
  SELECT n.local_date, min(n.sent_at),
         (array_agg(n.since ORDER BY n.sent_at, n.id))[1],
         array_agg(n.user_id ORDER BY n.sent_at, n.id)
    FROM named n
   GROUP BY n.local_date
   ORDER BY n.local_date
$$;

REVOKE ALL ON FUNCTION public.to_submit_reminders(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.to_submit_reminders(uuid, uuid) TO service_role;

COMMENT ON FUNCTION public.to_submit_reminders(uuid, uuid) IS
  'The To submit summaries that named the case of a submission group, one row per workspace day, oldest first. Service role only: the caller checks who may read the group or the case. Migration 442.';

-- ---------- 7. Saving the wording ----------

-- One step's text; NULL or blank is the built-in wording again. Returns
-- what was saved. HINT bad_step or bad_text says what was refused.
CREATE OR REPLACE FUNCTION public.staff_alert_to_submit_text_save(p_step text, p_text text)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_acct uuid := public.current_account_id();
  v_text text;
BEGIN
  IF v_acct IS NULL OR public.current_role_rank() < 4 THEN
    RAISE EXCEPTION 'Only a Superadmin or admin can change the To submit reminders' USING ERRCODE = '42501';
  END IF;
  IF p_step IS NULL OR p_step NOT IN ('to_submit_coordinators', 'to_submit_people') THEN
    RAISE EXCEPTION 'Unknown step %', p_step USING ERRCODE = '22023', HINT = 'bad_step';
  END IF;
  IF p_text ~ '[^[:space:]]' THEN
    -- Blank lines before and after go; the first line keeps its indent.
    v_text := regexp_replace(regexp_replace(p_text, '^[[:space:]]*\n', ''), '[[:space:]]+$', '');
    IF char_length(v_text) > 2000 OR strpos(v_text, '{cases}') = 0 THEN
      RAISE EXCEPTION 'The text must contain {cases} and have at most 2000 characters'
        USING ERRCODE = '22023', HINT = 'bad_text';
    END IF;
  END IF;

  -- updated_at stays (see the head); a new row is switched off.
  INSERT INTO public.staff_alert_to_submit (account_id, updated_by)
  VALUES (v_acct, auth.uid())
  ON CONFLICT (account_id) DO NOTHING;
  UPDATE public.staff_alert_to_submit x
     SET coordinator_text = CASE p_step WHEN 'to_submit_coordinators' THEN v_text ELSE x.coordinator_text END,
         people_text = CASE p_step WHEN 'to_submit_people' THEN v_text ELSE x.people_text END
   WHERE x.account_id = v_acct;
  RETURN v_text;
END;
$$;

REVOKE ALL ON FUNCTION public.staff_alert_to_submit_text_save(text, text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.staff_alert_to_submit_text_save(text, text) TO authenticated;

COMMENT ON FUNCTION public.staff_alert_to_submit_text_save(text, text) IS
  'Saves the wording of one To submit summary, or NULL for the built-in one; leaves updated_at alone. Owners and admins of the active workspace. Migration 442.';

-- ---------- 8. A customer's data export ----------

-- 221's privacy_strip (the same body is there): the export holds no staff
-- ids, and a reminder keeps them inside `details`.
CREATE OR REPLACE FUNCTION public.privacy_strip(p jsonb)
RETURNS jsonb
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $$
  SELECT coalesce(jsonb_object_agg(k,
           -- The staff a To submit reminder went to (442).
           CASE WHEN k = 'details' AND jsonb_typeof(v) = 'object' THEN v - 'people' ELSE v END), '{}'::jsonb)
    FROM jsonb_each(p) AS e(k, v)
   WHERE k NOT IN ('account_id', 'user_id', 'created_by', 'updated_by', 'assigned_to', 'agent_id',
                   'coordinator_id', 'sender_id', 'sender_user_id', 'actor_id', 'author_id', 'registered_by',
                   'uploaded_by', 'decided_by', 'recorded_by', 'noted_by', 'owner_user_id', 'classified_by',
                   'notes_updated_by', 'personal_owner_id', 'assigned_agent_id', 'storage_path', 'storage_bucket',
                   'media_url', 'nas_name', 'ciphertext', 'blind_index', 'avatar_url', 'header_media_url',
                   'channel_id', 'send_channel_id', 'folder_id', 'claimed_at', 'agent_username', 'agent_name',
                   'agent_email', 'agent_team')
     AND k !~ '(_hash|_sha256|sha256)$'
     -- any other staff identifier: *_by, and user / actor / author /
     -- agent / coordinator / reviewer ids
     AND k !~ '_by$'
     AND k !~ '(user|actor|author|agent|coordinator|reviewer)_id$'
$$;

RESET lock_timeout;
