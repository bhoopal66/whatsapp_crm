-- Migration 386: customer document reading. Settings start off and only
-- an owner/admin writes them; a document is queued only while they are
-- on; a viewer, an agent who cannot see the customer and another
-- workspace see no reading; doc_reading_doc_visible agrees with the
-- customer_documents policies; an agent who sees the customer confirms;
-- clients write neither table nor anything under doc-enhanced/; the
-- claim's lease and token; an enhanced copy's text is never trusted
-- (needs_check unless unreadable, even unjudged); 'release' returns the
-- attempt; an expired lease with 5 attempts is failed, not reclaimed;
-- octet-stream is queued by extension; a later run keeps the copy's
-- path; the erase removes the rows and names every copy by its path.
--
-- ONE statement: `supabase db query --file` rejects several. Fixtures
-- (emails prefixed docread386-) are rolled back by a sentinel exception.
DO $verify$
DECLARE
  u_owner uuid := '00000000-0000-4000-8000-000000386001';
  u_agent uuid := '00000000-0000-4000-8000-000000386002'; -- owns c1
  u_other uuid := '00000000-0000-4000-8000-000000386003'; -- agent, cannot see c1
  u_view  uuid := '00000000-0000-4000-8000-000000386004'; -- viewer
  u_admin uuid := '00000000-0000-4000-8000-000000386005';
  u_far   uuid := '00000000-0000-4000-8000-000000386006'; -- another workspace
  a_acct  uuid;
  b_acct  uuid;
  c1      uuid;
  cv1     uuid;
  m1      uuid;
  m2      uuid;
  m3      uuid;
  m4      uuid;
  m5      uuid;
  d4      uuid;
  d5      uuid;
  r4      uuid;
  i       int;
  d1      uuid;
  d2      uuid;
  d3      uuid;
  r1      uuid;
  tok     timestamptz;
  tok2    timestamptz;
  v       text;
  objs    jsonb;
  u       uuid;
  n       int := 0;
  failed  text[] := '{}';
BEGIN
  BEGIN
  -- Run a SELECT as p_role signed in as p_uid: its value, or
  -- 'ERROR <sqlstate> [<hint>]'.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.dr_try(p_role text, p_uid uuid, p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE v text; h text;
    BEGIN
      BEGIN
        PERFORM set_config('request.jwt.claim.sub', coalesce(p_uid::text, ''), true);
        PERFORM set_config('request.jwt.claims',
          json_build_object('sub', p_uid, 'role', p_role)::text, true);
        EXECUTE format('SET LOCAL ROLE %I', p_role);
        EXECUTE p_sql INTO v;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN coalesce(v, 'NULL');
      EXCEPTION WHEN OTHERS THEN
        GET STACKED DIAGNOSTICS h = PG_EXCEPTION_HINT;
        RESET ROLE;
        PERFORM set_config('request.jwt.claim.sub', '', true);
        PERFORM set_config('request.jwt.claims', '', true);
        RETURN 'ERROR ' || SQLSTATE || ' [' || coalesce(h, '') || ']';
      END;
    END $body$
  $fn$;

  -- ---------- fixture ----------
  INSERT INTO auth.users (id, email) VALUES
    (u_owner, 'docread386-owner@example.invalid'), (u_agent, 'docread386-agent@example.invalid'),
    (u_other, 'docread386-other@example.invalid'), (u_view, 'docread386-view@example.invalid'),
    (u_admin, 'docread386-admin@example.invalid'), (u_far, 'docread386-far@example.invalid')
  ON CONFLICT DO NOTHING;
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  SELECT account_id INTO b_acct FROM profiles WHERE user_id = u_far;
  IF a_acct IS NULL OR b_acct IS NULL OR a_acct = b_acct THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision two accounts';
  END IF;
  UPDATE profiles SET account_id = a_acct, account_role = 'agent' WHERE user_id IN (u_agent, u_other);
  UPDATE profiles SET account_id = a_acct, account_role = 'viewer' WHERE user_id = u_view;
  UPDATE profiles SET account_id = a_acct, account_role = 'admin' WHERE user_id = u_admin;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_agent, '971500386001', 'DR one')
    RETURNING id INTO c1;
  INSERT INTO conversations (account_id, user_id, contact_id) VALUES (a_acct, u_agent, c1) RETURNING id INTO cv1;
  INSERT INTO messages (conversation_id, sender_type, content_type, media_url)
    VALUES (cv1, 'customer', 'document', 'https://x.invalid/dr1.pdf') RETURNING id INTO m1;
  INSERT INTO messages (conversation_id, sender_type, content_type, media_url)
    VALUES (cv1, 'customer', 'image', 'https://x.invalid/dr2.jpg') RETURNING id INTO m2;
  INSERT INTO messages (conversation_id, sender_type, content_type, media_url)
    VALUES (cv1, 'customer', 'document', 'https://x.invalid/dr3.txt') RETURNING id INTO m3;
  INSERT INTO messages (conversation_id, sender_type, content_type, media_url)
    VALUES (cv1, 'customer', 'document', 'https://x.invalid/dr4.pdf') RETURNING id INTO m4;
  INSERT INTO messages (conversation_id, sender_type, content_type, media_url)
    VALUES (cv1, 'customer', 'document', 'https://x.invalid/dr5.bin') RETURNING id INTO m5;

  -- ---------- (a) settings: off by default, owner/admin writes ----------
  PERFORM customer_documents_record(a_acct, c1, 'chat', 'document', 'https://x.invalid/dr1.pdf', now(),
                                    cv1, m1, NULL, 'application/pdf', 'dr1.pdf', NULL);
  SELECT id INTO d1 FROM customer_documents WHERE message_id = m1;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM customer_doc_readings WHERE document_id = d1) THEN
    failed := failed || 'a document was queued with no settings row'::text;
  END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_agent,
    'SELECT (public.doc_reading_settings_set(true, false, false, 1::smallint, 2::smallint, NULL)).enabled::text');
  IF v NOT LIKE 'ERROR 42501 [NOT_ALLOWED]%' THEN failed := failed || ('an agent changed the settings: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_admin,
    format('INSERT INTO public.doc_reading_settings (account_id, enabled) VALUES (%L, true) RETURNING enabled::text', a_acct));
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a client inserted settings directly: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_admin,
    'SELECT (public.doc_reading_settings_set(true, false, false, 9::smallint, 2::smallint, NULL)).enabled::text');
  IF v NOT LIKE 'ERROR 22023 [INVALID]%' THEN failed := failed || ('creativity 9 was accepted: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_admin,
    'SELECT (public.doc_reading_settings_set(true, false, false, 1::smallint, 2::smallint, NULL)).enabled::text');
  IF v <> 'true' THEN failed := failed || ('the admin could not switch reading on: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_admin,
    'SELECT (public.doc_reading_settings_set(false, false, false, 1::smallint, 2::smallint, ''2001-01-01'')).enabled::text');
  IF v NOT LIKE 'ERROR 40001 [STALE]%' THEN failed := failed || ('an outdated save was accepted: ' || v); END IF;
  n := n + 1;
  IF (SELECT ai_vision OR enhance OR enhance_creativity <> 1 OR enhance_factor <> 2
        FROM doc_reading_settings WHERE account_id = a_acct) THEN
    failed := failed || 'vision or enhancement did not stay at their defaults'::text;
  END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_view,
    format('SELECT count(*)::text FROM public.doc_reading_settings WHERE account_id = %L', a_acct));
  IF v <> '1' THEN failed := failed || ('a member could not read the settings: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_far,
    format('SELECT count(*)::text FROM public.doc_reading_settings WHERE account_id = %L', a_acct));
  IF v <> '0' THEN failed := failed || ('another workspace read the settings: ' || v); END IF;

  -- ---------- (b) enqueue while on ----------
  PERFORM customer_documents_record(a_acct, c1, 'chat', 'image', 'https://x.invalid/dr2.jpg', now(),
                                    cv1, m2, NULL, 'image/jpeg', NULL, NULL);
  PERFORM customer_documents_record(a_acct, c1, 'chat', 'document', 'https://x.invalid/dr3.txt', now(),
                                    cv1, m3, NULL, 'text/plain', 'dr3.txt', NULL);
  SELECT id INTO d2 FROM customer_documents WHERE message_id = m2;
  SELECT id INTO d3 FROM customer_documents WHERE message_id = m3;
  SELECT id INTO r1 FROM customer_doc_readings WHERE document_id = d2 AND status = 'pending';
  n := n + 1;
  IF r1 IS NULL THEN failed := failed || 'a picture recorded while on was not queued'::text; END IF;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM customer_doc_readings WHERE document_id = d3) THEN
    failed := failed || 'a text file was queued'::text;
  END IF;

  -- ---------- (c) who sees a reading ----------
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_agent,
    format('SELECT count(*)::text FROM public.customer_doc_readings WHERE id = %L', r1));
  IF v <> '1' THEN failed := failed || ('the agent who sees the customer saw no reading: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_far,
    format('SELECT count(*)::text FROM public.customer_doc_readings WHERE id = %L', r1));
  IF v <> '0' THEN failed := failed || ('another workspace saw the reading: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_other,
    format('SELECT count(*)::text FROM public.customer_doc_readings WHERE id = %L', r1));
  IF v <> '0' THEN failed := failed || ('an agent who cannot see the customer saw the reading: ' || v); END IF;
  -- The definer's restatement agrees with RLS for every fixture person.
  FOREACH u IN ARRAY ARRAY[u_owner, u_agent, u_other, u_view, u_admin, u_far] LOOP
    n := n + 1;
    v := pg_temp.dr_try('authenticated', u, format(
      'SELECT ((SELECT count(*) FROM public.customer_documents WHERE id = %L) = 1)::text', d2));
    PERFORM set_config('request.jwt.claim.sub', u::text, true);
    PERFORM set_config('request.jwt.claims', json_build_object('sub', u, 'role', 'authenticated')::text, true);
    IF v <> public.doc_reading_doc_visible(d2)::text THEN
      failed := failed || format('doc_reading_doc_visible disagrees with RLS for %s (RLS %s)', u, v);
    END IF;
    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claims', '', true);
  END LOOP;

  -- ---------- (d) clients write nothing directly ----------
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_admin,
    format('INSERT INTO public.customer_doc_readings (account_id, document_id) VALUES (%L, %L) RETURNING id::text', a_acct, d3));
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a client inserted a reading: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_admin,
    format('UPDATE public.customer_doc_readings SET status = ''confirmed'' WHERE id = %L RETURNING id::text', r1));
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a client updated a reading: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_agent, 'SELECT count(*)::text FROM public.doc_reading_claim(5)');
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a client claimed readings: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_admin, format(
    'INSERT INTO storage.objects (bucket_id, name, owner) VALUES (''chat-media'', %L, %L) RETURNING name',
    'account-' || a_acct || '/doc-enhanced/' || d2 || '.png', u_admin));
  IF v NOT LIKE 'ERROR 42501%' THEN failed := failed || ('a client wrote under doc-enhanced/: ' || v); END IF;

  -- ---------- (e) claim, lease and token ----------
  SELECT c.claimed_at INTO tok FROM doc_reading_claim(5) c WHERE c.id = r1;
  n := n + 1;
  IF tok IS NULL THEN failed := failed || 'the pending reading was not claimed'::text; END IF;
  n := n + 1;
  IF EXISTS (SELECT 1 FROM doc_reading_claim(5) c WHERE c.id = r1) THEN
    failed := failed || 'a reading under a live lease was claimed twice'::text;
  END IF;
  n := n + 1;
  BEGIN
    PERFORM doc_reading_settle(r1, tok - interval '1 second', 'failed', NULL, 'x');
    failed := failed || 'a settle with another token was accepted'::text;
  EXCEPTION WHEN object_not_in_prerequisite_state THEN NULL;
  END;
  UPDATE customer_doc_readings SET claimed_at = claimed_at - interval '6 minutes' WHERE id = r1;
  SELECT c.claimed_at INTO tok2 FROM doc_reading_claim(5) c WHERE c.id = r1;
  n := n + 1;
  IF tok2 IS NULL THEN failed := failed || 'an expired lease was not claimed again'::text; END IF;

  -- An enhanced copy's text is never 'read'.
  v := doc_reading_settle(r1, tok2, 'done', jsonb_build_object(
    'status', 'read', 'engine', 'tesseract', 'enhanced', true,
    'enhanced_path', 'account-' || a_acct || '/doc-enhanced/' || d2 || '.png',
    'text', 'EMIRATES ID 784', 'fields', '{}'::jsonb, 'missing_fields', '["expiry"]'::jsonb,
    'doc_type', 'emirates_id', 'p_doc_type', 0.9, 'readability', 'readable', 'p_readable', 0.8,
    'passes', '[]'::jsonb), NULL);
  n := n + 1;
  IF v <> 'needs_check' OR (SELECT status FROM customer_doc_readings WHERE id = r1) <> 'needs_check' THEN
    failed := failed || ('text from an enhanced copy was settled as ' || v);
  END IF;

  -- ---------- (f) confirm ----------
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_view, format('SELECT public.doc_reading_confirm(%L, NULL)', r1));
  IF v NOT LIKE 'ERROR 42501 [NOT_ALLOWED]%' THEN failed := failed || ('a viewer confirmed: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_other, format('SELECT public.doc_reading_confirm(%L, NULL)', r1));
  IF v NOT LIKE 'ERROR P0002 [NOT_FOUND]%' THEN
    failed := failed || ('an agent who cannot see the customer confirmed: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_far, format('SELECT public.doc_reading_confirm(%L, NULL)', r1));
  IF v NOT LIKE 'ERROR P0002 [NOT_FOUND]%' THEN failed := failed || ('another workspace confirmed: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_agent, format('SELECT public.doc_reading_confirm(%L, %L)', r1, 'EMIRATES ID 784-1'));
  IF v <> 'confirmed'
     OR (SELECT corrected_text <> 'EMIRATES ID 784-1' OR read_text <> 'EMIRATES ID 784' OR confirmed_by <> u_agent
           FROM customer_doc_readings WHERE id = r1) THEN
    failed := failed || ('the agent could not confirm with a correction: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_agent, format('SELECT public.doc_reading_confirm(%L, NULL)', r1));
  IF v NOT LIKE 'ERROR 55000 [STATE]%' THEN failed := failed || ('a confirmed reading was confirmed again: ' || v); END IF;

  -- ---------- (f2) review fixes ----------
  -- A generic octet-stream is queued by its extension, as fileKind() reads it.
  PERFORM customer_documents_record(a_acct, c1, 'chat', 'document', 'https://x.invalid/dr4.pdf', now(),
                                    cv1, m4, NULL, 'application/octet-stream', 'scan.PDF', NULL);
  PERFORM customer_documents_record(a_acct, c1, 'chat', 'document', 'https://x.invalid/dr5.bin', now(),
                                    cv1, m5, NULL, 'application/octet-stream', 'data.bin', NULL);
  SELECT id INTO d4 FROM customer_documents WHERE message_id = m4;
  SELECT id INTO d5 FROM customer_documents WHERE message_id = m5;
  SELECT id INTO r4 FROM customer_doc_readings WHERE document_id = d4;
  n := n + 1;
  IF r4 IS NULL OR EXISTS (SELECT 1 FROM customer_doc_readings WHERE document_id = d5) THEN
    failed := failed || 'octet-stream was not queued by its extension'::text;
  END IF;

  -- 'release' hands a never-started claim back and returns its attempt.
  SELECT c.claimed_at INTO tok FROM doc_reading_claim(5) c WHERE c.id = r4;
  v := doc_reading_settle(r4, tok, 'release', NULL, NULL);
  n := n + 1;
  IF v <> 'pending' OR (SELECT attempts FROM customer_doc_readings WHERE id = r4) <> 0 THEN
    failed := failed || ('release did not return the attempt: ' || v);
  END IF;

  -- Enhanced text that Jev could not judge still waits for a person; an
  -- enhanced copy Jev found unreadable stays unreadable.
  SELECT c.claimed_at INTO tok FROM doc_reading_claim(5) c WHERE c.id = r4;
  v := doc_reading_settle(r4, tok, 'done', jsonb_build_object(
    'status', 'unjudged', 'engine', 'tesseract', 'enhanced', true,
    'enhanced_path', 'account-' || a_acct || '/doc-enhanced/' || d4 || '.png',
    'text', 'UPSCALED TEXT'), NULL);
  n := n + 1;
  IF v <> 'needs_check' THEN failed := failed || ('enhanced unjudged text settled as ' || v); END IF;
  UPDATE customer_doc_readings SET status = 'pending' WHERE id = r4;
  SELECT c.claimed_at INTO tok FROM doc_reading_claim(5) c WHERE c.id = r4;
  v := doc_reading_settle(r4, tok, 'done', jsonb_build_object(
    'status', 'unreadable', 'enhanced', true, 'text', 'noise'), NULL);
  n := n + 1;
  IF v <> 'unreadable' THEN failed := failed || ('enhanced unreadable text settled as ' || v); END IF;
  -- A later run that stored no copy keeps the path of the copy that exists.
  n := n + 1;
  IF (SELECT enhanced_path FROM customer_doc_readings WHERE id = r4)
       IS DISTINCT FROM 'account-' || a_acct || '/doc-enhanced/' || d4 || '.png' THEN
    failed := failed || 'a run without a copy dropped the stored copy''s path'::text;
  END IF;

  -- A lease that ran out with 5 attempts spent is failed, not reclaimed.
  UPDATE customer_doc_readings
     SET status = 'reading', attempts = 5, claimed_at = now() - interval '6 minutes'
   WHERE id = r4;
  SELECT count(*) INTO i FROM doc_reading_claim(5) c WHERE c.id = r4;
  n := n + 1;
  IF i <> 0 OR (SELECT status || '/' || coalesce(last_error, '') FROM customer_doc_readings WHERE id = r4)
       <> 'failed/lease_expired' THEN
    failed := failed || 'an expired lease with 5 attempts spent was claimed again'::text;
  END IF;
  -- The column forgotten: the erase must still name the copy (below).
  UPDATE customer_doc_readings SET enhanced_path = NULL WHERE id = r4;

  -- ---------- (g) retry ----------
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_agent, format('SELECT public.doc_reading_retry(%L)', d1));
  IF v NOT LIKE 'ERROR 42501 [NOT_ALLOWED]%' THEN failed := failed || ('an agent queued a reading: ' || v); END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_admin, format('SELECT public.doc_reading_retry(%L)', d1));
  IF v <> 'pending' OR NOT EXISTS (SELECT 1 FROM customer_doc_readings WHERE document_id = d1 AND status = 'pending') THEN
    failed := failed || ('the admin could not read an older document: ' || v);
  END IF;
  n := n + 1;
  v := pg_temp.dr_try('authenticated', u_admin, format('SELECT public.doc_reading_retry(%L)', d2));
  IF v NOT LIKE 'ERROR 55000 [STATE]%' THEN failed := failed || ('a confirmed reading was queued again: ' || v); END IF;

  -- ---------- (h) erase ----------
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM privacy_extensions WHERE name = 'customer_doc_readings'
                    AND export_fn = 'privacy_doc_readings_export' AND erase_fn = 'privacy_doc_readings_erase') THEN
    failed := failed || 'the readings are not registered in privacy_extensions'::text;
  END IF;
  n := n + 1;
  IF jsonb_array_length(privacy_doc_readings_export(a_acct, c1)) <> 3 THEN
    failed := failed || 'the export did not list the three readings'::text;
  END IF;
  objs := privacy_doc_readings_erase(a_acct, c1);
  n := n + 1;
  IF (objs #>> '{counts,customer_doc_readings}')::int <> 3
     OR EXISTS (SELECT 1 FROM customer_doc_readings r JOIN customer_documents d ON d.id = r.document_id
                 WHERE d.contact_id = c1) THEN
    failed := failed || ('the erase left readings: ' || objs::text);
  END IF;
  n := n + 1;
  IF NOT (objs -> 'objects') @> jsonb_build_array(jsonb_build_object(
            'bucket', 'chat-media', 'path', 'account-' || a_acct || '/doc-enhanced/' || d2 || '.png')) THEN
    failed := failed || ('the erase did not name the enhanced copy: ' || objs::text);
  END IF;
  n := n + 1;
  IF NOT (objs -> 'objects') @> jsonb_build_array(jsonb_build_object(
            'bucket', 'chat-media', 'path', 'account-' || a_acct || '/doc-enhanced/' || d4 || '.png')) THEN
    failed := failed || ('the erase missed a copy whose path the row forgot: ' || objs::text);
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT386', MESSAGE = 'verify-doc-reading rollback';
  EXCEPTION WHEN SQLSTATE 'ZT386' THEN NULL;
  END;
  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'doc reading verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'doc reading verification passed (% checks)', n;
END
$verify$;
