-- Behavioural regression suite for migration 377.
--
-- 1. An interview moved away and back to its original time gets its
--    reminder again: the row the move cancelled ('interview_changed',
--    never sent) is queued anew, fresh (attempts 0, no error), with no
--    second row; a row sent, in a claim or cancelled for another reason
--    stays as it is.
-- 2. A desk digest marked 'unconfirmed' (the gateway may have sent it)
--    counts toward the shared daily cap, a 'failed' one does not, and an
--    unconfirmed one is never claimed or marked again.
-- ONE statement on purpose, rolled back on success (see
-- verify-hr-automsg-rcs.sql).

DO $verify$
DECLARE
  u_owner UUID := '00000000-0000-4000-8000-000000377001';  -- owner of A
  u_lead  UUID := '00000000-0000-4000-8000-000000377002';  -- recruiter lead
  a_acct  UUID;
  k1 UUID; k2 UUID;           -- contacts
  v1 UUID; v2 UUID;           -- recruitment conversations
  o1 UUID; o2 UUID; o3 UUID;  -- HR outbox rows
  cu1 UUID; cu2 UUID;         -- desk customers
  d1 UUID; d2 UUID;           -- digests
  b  INT;
  t1 timestamptz := date_trunc('second', now()) + interval '3 hours';
  t2 timestamptz := date_trunc('second', now()) + interval '5 hours';
  r       TEXT;
  c       TEXT[] := '{}';  -- one element per check: NULL = passed
  failed  TEXT[];
  n       INT := 0;
BEGIN
  BEGIN
  -- Run a statement as a signed-in user (p_uid) or, with p_uid NULL, as
  -- the service role with no user: the value / 'ok', or
  -- 'ERROR <sqlstate> <hint>: <message>'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.rdf_as(p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; st text; h text; m text;
    BEGIN
      BEGIN
        IF p_uid IS NULL THEN
          PERFORM set_config('request.jwt.claim.sub', '', true);
          PERFORM set_config('request.jwt.claims',
            json_build_object('role', 'service_role')::text, true);
          SET LOCAL ROLE service_role;
        ELSE
          PERFORM set_config('request.jwt.claim.sub', p_uid::text, true);
          PERFORM set_config('request.jwt.claims',
            json_build_object('sub', p_uid, 'role', 'authenticated')::text, true);
          SET LOCAL ROLE authenticated;
        END IF;
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(nullif(v, ''), 'ok');  -- a void RPC casts to ''
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS st = RETURNED_SQLSTATE, h = PG_EXCEPTION_HINT,
                                m = MESSAGE_TEXT;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN format('ERROR %s %s: %s', st, coalesce(h, ''), m);
      END;
    END $body$
  $fn$;

  -- NULL when `got` matches the LIKE pattern, else the named failure.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.rdf_chk(p_label text, p_got text, p_want text)
    RETURNS text LANGUAGE sql AS $body$
      SELECT CASE WHEN p_got LIKE p_want THEN NULL
                  ELSE p_label || ' (got ' || left(coalesce(p_got, '<null>'), 200) || ')' END
    $body$
  $fn$;

  -- ---------- Fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'rdf377-owner@example.invalid'),
    (u_lead,  'rdf377-lead@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_owner;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id = u_lead;
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (a_acct, u_owner, '971503770001', 'RDF One') RETURNING id INTO k1;
  INSERT INTO contacts (account_id, user_id, phone, name)
  VALUES (a_acct, u_owner, '971503770002', 'RDF Two') RETURNING id INTO k2;
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id)
  VALUES (a_acct, u_owner, k1, u_lead) RETURNING id INTO v1;
  INSERT INTO conversations (account_id, user_id, contact_id, assigned_agent_id)
  VALUES (a_acct, u_owner, k2, u_lead) RETURNING id INTO v2;
  INSERT INTO hr_conversations (conversation_id, account_id, inbox, stage_key)
  VALUES (v1, a_acct, 'recruiter', 'hr_interview');
  INSERT INTO hr_conversations (conversation_id, account_id, inbox, stage_key)
  VALUES (v2, a_acct, 'recruiter', 'hr_interview');
  r := pg_temp.rdf_as(u_owner, format('SELECT public.hr_member_set(%L, ''recruiter'', ''lead'')', u_lead))
    || pg_temp.rdf_as(u_lead, 'SELECT public.hr_automsg_trigger_set(''interview_reminder'', true)::text');
  IF r LIKE '%ERROR%' THEN RAISE EXCEPTION 'fixture: %', r; END IF;

  -- ---------- 1. Away and back ----------
  r := pg_temp.rdf_as(u_lead, format('SELECT (public.hr_set_interview(%L, %L)).conversation_id::text', v1, t1));
  IF r LIKE '%ERROR%' THEN RAISE EXCEPTION 'fixture: %', r; END IF;
  r := pg_temp.rdf_as(NULL, 'SELECT public.hr_automsg_enqueue_interview_reminders(now())::text');
  c := c || pg_temp.rdf_chk('the first time queues', r, '1');
  SELECT x.id INTO o1 FROM hr_automsg_outbox x
   WHERE x.conversation_id = v1 AND x.trigger = 'interview_reminder';
  r := pg_temp.rdf_as(u_lead, format('SELECT (public.hr_set_interview(%L, %L)).conversation_id::text', v1, t2));
  IF r LIKE '%ERROR%' THEN RAISE EXCEPTION 'fixture: %', r; END IF;
  r := pg_temp.rdf_as(NULL, 'SELECT public.hr_automsg_enqueue_interview_reminders(now())::text');
  c := c || pg_temp.rdf_chk('the second time queues', r, '1');
  SELECT x.id INTO o2 FROM hr_automsg_outbox x
   WHERE x.conversation_id = v1 AND x.trigger = 'interview_reminder' AND x.id <> o1;
  -- o1 failed a try before the move cancelled it.
  UPDATE hr_automsg_outbox x SET attempts = 2, claimed_at = now() - interval '1 hour',
                                 created_at = now() - interval '2 hours'
   WHERE x.id = o1;
  r := (SELECT x.status || ':' || coalesce(x.last_error, '-') FROM hr_automsg_outbox x WHERE x.id = o1);
  c := c || pg_temp.rdf_chk('the first reminder was cancelled by the move', r, 'cancelled:interview_changed');

  r := pg_temp.rdf_as(u_lead, format('SELECT (public.hr_set_interview(%L, %L)).conversation_id::text', v1, t1));
  c := c || pg_temp.rdf_chk('moved back to the first time', r, v1::text);
  r := pg_temp.rdf_as(NULL, 'SELECT public.hr_automsg_enqueue_interview_reminders(now())::text');
  c := c || pg_temp.rdf_chk('moving back queues the reminder again', r, '1');
  r := (SELECT concat_ws('|', x.status, coalesce(x.last_error, '-'), x.attempts,
                         coalesce(x.claimed_at::text, '-'), x.created_at > now() - interval '1 minute',
                         x.params->>'interview_at')
          FROM hr_automsg_outbox x WHERE x.id = o1);
  c := c || pg_temp.rdf_chk('the first row is queued afresh', r,
    'queued|-|0|-|t|' || to_char(t1 AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'));
  r := (SELECT count(*) FROM hr_automsg_outbox x WHERE x.conversation_id = v1)::text
    || '/' || (SELECT x.status FROM hr_automsg_outbox x WHERE x.id = o2);
  c := c || pg_temp.rdf_chk('no second row; the moved-from one is cancelled', r, '2/cancelled');
  r := pg_temp.rdf_as(NULL, 'SELECT public.hr_automsg_enqueue_interview_reminders(now())::text');
  c := c || pg_temp.rdf_chk('queued once', r, '0');
  r := pg_temp.rdf_as(NULL, format('SELECT coalesce(public.hr_automsg_row_state(%L)->>''stale'', ''none'')', o1));
  c := c || pg_temp.rdf_chk('the revived reminder is still true', r, 'none');

  -- ---------- 1b. What stays as it is ----------
  UPDATE hr_conversations SET interview_at = t1 WHERE conversation_id = v2;
  r := pg_temp.rdf_as(NULL, 'SELECT public.hr_automsg_enqueue_interview_reminders(now())::text');
  c := c || pg_temp.rdf_chk('the second chat queues', r, '1');
  SELECT x.id INTO o3 FROM hr_automsg_outbox x WHERE x.conversation_id = v2;
  UPDATE hr_automsg_outbox x SET status = 'cancelled', last_error = 'opted_out' WHERE x.id = o3;
  r := pg_temp.rdf_as(NULL, 'SELECT public.hr_automsg_enqueue_interview_reminders(now())::text')
    || '/' || (SELECT x.status || ':' || x.last_error FROM hr_automsg_outbox x WHERE x.id = o3);
  c := c || pg_temp.rdf_chk('a row cancelled for another reason stays', r, '0/cancelled:opted_out');
  UPDATE hr_automsg_outbox x SET last_error = 'interview_changed', sent_at = now() WHERE x.id = o3;
  r := pg_temp.rdf_as(NULL, 'SELECT public.hr_automsg_enqueue_interview_reminders(now())::text')
    || '/' || (SELECT x.status FROM hr_automsg_outbox x WHERE x.id = o3);
  c := c || pg_temp.rdf_chk('a sent row stays', r, '0/cancelled');
  UPDATE hr_automsg_outbox x SET sent_at = NULL, claim_state = 'unconfirmed' WHERE x.id = o3;
  r := pg_temp.rdf_as(NULL, 'SELECT public.hr_automsg_enqueue_interview_reminders(now())::text')
    || '/' || (SELECT x.status FROM hr_automsg_outbox x WHERE x.id = o3);
  c := c || pg_temp.rdf_chk('a row in a claim stays', r, '0/cancelled');

  -- ---------- 2. An unconfirmed digest counts ----------
  INSERT INTO desk_customers (account_id, trade_licence_no, legal_name, created_by)
  VALUES (a_acct, 'RDF377A', 'rdf377 one', u_owner) RETURNING id INTO cu1;
  INSERT INTO desk_customers (account_id, trade_licence_no, legal_name, created_by)
  VALUES (a_acct, 'RDF377B', 'rdf377 two', u_owner) RETURNING id INTO cu2;
  b := automated_sends_today(a_acct, k2, now(), 'Asia/Dubai');
  INSERT INTO desk_digest_outbox (account_id, customer_id, contact_id, conversation_id, local_day,
                                  app_number, summary, pending, status, attempts, claimed_at)
  VALUES (a_acct, cu1, k2, v2, desk_today(now()), 'TC-26-37701', 'All banks: Ejari', 1,
          'sending', 1, now())
  RETURNING id INTO d1;
  INSERT INTO desk_digest_outbox (account_id, customer_id, contact_id, conversation_id, local_day,
                                  app_number, summary, pending, status, attempts, claimed_at)
  VALUES (a_acct, cu2, k2, v2, desk_today(now()), 'TC-26-37702', 'All banks: Ejari', 1,
          'sending', 1, now())
  RETURNING id INTO d2;
  r := pg_temp.rdf_as(NULL, format(
         'SELECT public.desk_digest_mark(%L, ''unconfirmed'', NULL, NULL, ''MetaError'', now())::text', d1))
    || '/' || pg_temp.rdf_as(NULL, format(
         'SELECT public.desk_digest_mark(%L, ''failed'', NULL, NULL, ''DigestRefusal'', now())::text', d2));
  c := c || pg_temp.rdf_chk('the service role marks unconfirmed and failed', r, 'true/true');
  r := (SELECT concat_ws('|', x.status, coalesce(x.sent_at::text, '-'), x.status_reason)
          FROM desk_digest_outbox x WHERE x.id = d1);
  c := c || pg_temp.rdf_chk('the unconfirmed row', r, 'unconfirmed|-|MetaError');
  r := (automated_sends_today(a_acct, k2, now(), 'Asia/Dubai') - b)::text;
  c := c || pg_temp.rdf_chk('the unconfirmed digest counts toward the cap, the failed one not', r, '1');
  r := pg_temp.rdf_as(NULL, format(
         'SELECT public.desk_digest_mark(%L, ''sent'', ''wamid.x'', NULL, NULL, now())::text', d1))
    || '/' || (SELECT x.status FROM desk_digest_outbox x WHERE x.id = d1)
    || '/' || pg_temp.rdf_as(NULL, format(
         'SELECT count(*)::text FROM public.desk_digest_claim(now()) x WHERE x.id = %L', d1));
  c := c || pg_temp.rdf_chk('an unconfirmed digest is never marked or claimed again', r, 'false/unconfirmed/0');
  r := pg_temp.rdf_as(NULL, format(
         'SELECT public.desk_digest_mark(%L, ''bogus'', NULL, NULL, NULL, now())::text', d2));
  c := c || pg_temp.rdf_chk('any other outcome is refused', r, 'ERROR 23514 INVALID%');

  r := concat_ws('/',
    has_function_privilege('service_role', 'public.hr_automsg_enqueue_interview_reminders(timestamptz)', 'EXECUTE'),
    has_function_privilege('authenticated', 'public.hr_automsg_enqueue_interview_reminders(timestamptz)', 'EXECUTE'),
    has_function_privilege('anon', 'public.hr_automsg_enqueue_interview_reminders(timestamptz)', 'EXECUTE'),
    has_function_privilege('service_role', 'public.desk_digest_mark(uuid,text,text,uuid,text,timestamptz)', 'EXECUTE'),
    has_function_privilege('authenticated', 'public.desk_digest_mark(uuid,text,text,uuid,text,timestamptz)', 'EXECUTE'),
    has_function_privilege('anon', 'public.desk_digest_mark(uuid,text,text,uuid,text,timestamptz)', 'EXECUTE'));
  c := c || pg_temp.rdf_chk('grants', r, 't/f/f/t/f/f');

  RAISE EXCEPTION 'verify-reminder-digest-fixes rollback' USING ERRCODE = 'P0099';
  EXCEPTION WHEN SQLSTATE 'P0099' THEN
    NULL;
  END;

  n := cardinality(c);
  SELECT array_agg(x) INTO failed FROM unnest(c) x WHERE x IS NOT NULL;
  IF failed IS NOT NULL THEN
    RAISE EXCEPTION 'verify-reminder-digest-fixes: % of % checks failed: %', cardinality(failed), n,
      array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'verify-reminder-digest-fixes: all % checks passed', n;
END
$verify$;
