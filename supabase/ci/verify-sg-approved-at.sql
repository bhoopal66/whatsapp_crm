-- Behavioural regression suite for migration 422: submission_groups.approved_at,
-- the "Not funded" tag's fact. An ACTIVE group whose tracker status first
-- reads Approved (any case, `_` as a space) is stamped once with the
-- status's time; a later status keeps it; another status leaves it NULL;
-- an ENDED group is never stamped and 267's guard still refuses the rest.
-- ONE statement; the fixtures are rolled back by a sentinel, the results
-- survive in plpgsql variables. Each write is read back in a statement of
-- its own (CLAUDE.md).

DO $verify$
DECLARE
  u_owner  UUID := '00000000-0000-4000-8000-000000422001';
  a_acct   UUID;
  w1       UUID;
  c1       UUID;
  g1       UUID; -- "Approved"
  g2       UUID; -- "APPROVED"
  g3       UUID; -- "approved " via sg_note_submission_status
  g4       UUID; -- never approved
  g5       UUID; -- ended first, then Approved
  g6       UUID; -- inserted at Approved
  acc      JSONB := '[]'::jsonb;
  t1       timestamptz;
  t2       timestamptz;
  i        INT;
  r        TEXT;
  n        INT := 0;
  failed   TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.vfa_ok(p_ok boolean, p_msg text) RETURNS text LANGUAGE sql AS
    $body$ SELECT CASE WHEN p_ok IS TRUE THEN NULL ELSE p_msg END $body$
  $fn$;
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.vfa_try(p_sql text) RETURNS text LANGUAGE plpgsql AS $body$
    BEGIN
      EXECUTE p_sql;
      RETURN 'ok';
    EXCEPTION WHEN OTHERS THEN
      RETURN SQLSTATE;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email) VALUES (u_owner, 'vfundui-owner@example.invalid');
  SELECT account_id INTO a_acct FROM profiles WHERE user_id = u_owner;
  INSERT INTO whatsapp_config (user_id, account_id, provider, phone_number_id, access_token, status, is_primary)
  VALUES (u_owner, a_acct, 'whapi', 'VFA-1', 'x', 'connected', true) RETURNING id INTO w1;
  INSERT INTO contacts (account_id, user_id, phone, name) VALUES (a_acct, u_owner, '971500422001', 'VFA one')
    RETURNING id INTO c1;
  g1 := (SELECT o.group_id FROM sg_open(a_acct, 'VFA-1', c1, w1, 'a', NULL, acc, NULL, 'group') o);
  g2 := (SELECT o.group_id FROM sg_open(a_acct, 'VFA-2', c1, w1, 'b', NULL, acc, NULL, 'group') o);
  g3 := (SELECT o.group_id FROM sg_open(a_acct, 'VFA-3', c1, w1, 'c', NULL, acc, NULL, 'group') o);
  g4 := (SELECT o.group_id FROM sg_open(a_acct, 'VFA-4', c1, w1, 'd', NULL, acc, NULL, 'group') o);
  g5 := (SELECT o.group_id FROM sg_open(a_acct, 'VFA-5', c1, w1, 'e', NULL, acc, NULL, 'group') o);

  -- ---------- 0. the column and the trigger ----------
  failed := array_append(failed, pg_temp.vfa_ok((SELECT count(*) = 5 AND bool_and(approved_at IS NULL)
    FROM submission_groups WHERE id IN (g1, g2, g3, g4, g5)), 'open: approved_at starts NULL')); n := n + 1;
  SELECT string_agg(t.tgname, ',' ORDER BY t.tgname) INTO r
    FROM pg_trigger t WHERE t.tgrelid = 'public.submission_groups'::regclass AND NOT t.tgisinternal
     AND t.tgname IN ('submission_groups_archived_guard', 'submission_groups_guard', 'submission_groups_stamp_approved');
  failed := array_append(failed, pg_temp.vfa_ok(
    r = 'submission_groups_archived_guard,submission_groups_guard,submission_groups_stamp_approved',
    'trigger: fires after both guards (' || coalesce(r, 'none') || ')')); n := n + 1;
  failed := array_append(failed, pg_temp.vfa_ok((SELECT n.nspname = 'private'
    FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE t.tgname = 'submission_groups_stamp_approved'), 'trigger: its function lives in private')); n := n + 1;
  failed := array_append(failed, pg_temp.vfa_ok(
    NOT has_function_privilege('authenticated', 'private.submission_groups_stamp_approved()', 'EXECUTE')
    AND NOT has_function_privilege('anon', 'private.submission_groups_stamp_approved()', 'EXECUTE'),
    'trigger: no client executes its function')); n := n + 1;

  -- ---------- 1. Approved, in any case ----------
  t1 := '2026-12-01 10:00:00+00';
  UPDATE submission_groups SET submission_status = 'Approved', submission_status_at = t1 WHERE id = g1;
  failed := array_append(failed, pg_temp.vfa_ok((SELECT approved_at = t1 FROM submission_groups WHERE id = g1),
    'stamp: "Approved" takes the status time')); n := n + 1;
  UPDATE submission_groups SET submission_status = 'APPROVED', submission_status_at = NULL WHERE id = g2;
  failed := array_append(failed, pg_temp.vfa_ok((SELECT approved_at IS NOT NULL AND approved_at > now() - interval '1 minute'
    FROM submission_groups WHERE id = g2), 'stamp: "APPROVED" with no status time takes now()')); n := n + 1;
  PERFORM sg_note_submission_status(g3, ' approved ');
  failed := array_append(failed, pg_temp.vfa_ok((SELECT approved_at IS NOT NULL AND approved_at = submission_status_at
    FROM submission_groups WHERE id = g3), 'stamp: " approved " through sg_note_submission_status')); n := n + 1;

  -- ---------- 2. kept, never moved ----------
  UPDATE submission_groups SET submission_status = 'Disbursal_pending', submission_status_at = '2026-12-02 10:00:00+00' WHERE id = g1;
  failed := array_append(failed, pg_temp.vfa_ok((SELECT approved_at = t1 FROM submission_groups WHERE id = g1),
    'keep: a later non-final status keeps it')); n := n + 1;
  UPDATE submission_groups SET submission_status = 'approved', submission_status_at = '2026-12-03 10:00:00+00' WHERE id = g1;
  failed := array_append(failed, pg_temp.vfa_ok((SELECT approved_at = t1 FROM submission_groups WHERE id = g1),
    'keep: a second Approved does not move it')); n := n + 1;
  UPDATE submission_groups SET approved_at = NULL WHERE id = g1;
  failed := array_append(failed, pg_temp.vfa_ok((SELECT approved_at IS NULL FROM submission_groups WHERE id = g1),
    'keep: no trigger on a write of approved_at alone')); n := n + 1;
  UPDATE submission_groups SET approved_at = t1 WHERE id = g1;

  -- ---------- 3. not Approved ----------
  UPDATE submission_groups SET submission_status = 'In-house review' WHERE id = g4;
  UPDATE submission_groups SET submission_status = 'Approved in principle' WHERE id = g4;
  UPDATE submission_groups SET submission_status = 'Not approved' WHERE id = g4;
  UPDATE submission_groups SET submission_status = NULL WHERE id = g4;
  failed := array_append(failed, pg_temp.vfa_ok((SELECT approved_at IS NULL FROM submission_groups WHERE id = g4),
    'none: other statuses leave it NULL')); n := n + 1;

  -- ---------- 4. inserted at Approved ----------
  INSERT INTO submission_groups (account_id, submission_ref, contact_id, channel_id, subject, submission_status, submission_status_at)
  VALUES (a_acct, 'VFA-6', c1, w1, 'f', 'Approved', '2026-12-04 10:00:00+00') RETURNING id INTO g6;
  failed := array_append(failed, pg_temp.vfa_ok((SELECT approved_at = '2026-12-04 10:00:00+00'::timestamptz
    FROM submission_groups WHERE id = g6), 'insert: an ACTIVE row inserted at Approved is stamped')); n := n + 1;

  -- ---------- 5. ENDED: never stamped, the guard unchanged ----------
  PERFORM sg_end(g5, 'test');
  failed := array_append(failed, pg_temp.vfa_ok((SELECT status = 'ENDED' AND approved_at IS NULL
    FROM submission_groups WHERE id = g5), 'ended: ended unapproved')); n := n + 1;
  failed := array_append(failed, pg_temp.vfa_ok(sg_note_submission_status(g5, 'Approved'),
    'ended: a later status is still stored (267)')); n := n + 1;
  failed := array_append(failed, pg_temp.vfa_ok((SELECT approved_at IS NULL AND submission_status = 'Approved'
    FROM submission_groups WHERE id = g5), 'ended: Approved on an ENDED group is not stamped')); n := n + 1;
  failed := array_append(failed, pg_temp.vfa_ok(
    pg_temp.vfa_try(format('UPDATE submission_groups SET approved_at = now() WHERE id = %L', g5)) = '42501'
    AND pg_temp.vfa_try(format('UPDATE submission_groups SET submission_status = ''APPROVED'', approved_at = now() WHERE id = %L', g5)) = '42501'
    AND pg_temp.vfa_try(format('UPDATE submission_groups SET subject = ''x'' WHERE id = %L', g5)) = '42501'
    AND pg_temp.vfa_try(format('UPDATE submission_groups SET submission_status = NULL WHERE id = %L', g5)) = '42501'
    AND pg_temp.vfa_try(format('DELETE FROM submission_groups WHERE id = %L', g5)) = '42501',
    'guard: nothing else of an ended group changes, approved_at included')); n := n + 1;
  failed := array_append(failed, pg_temp.vfa_ok((SELECT approved_at IS NULL FROM submission_groups WHERE id = g5),
    'ended: still unstamped after the refusals')); n := n + 1;
  -- ENDED after approval keeps its stamp (history), and stays frozen.
  PERFORM sg_end(g2, 'test');
  failed := array_append(failed, pg_temp.vfa_ok((SELECT status = 'ENDED' AND approved_at IS NOT NULL
    FROM submission_groups WHERE id = g2), 'ended: an approved group keeps approved_at')); n := n + 1;

  -- ---------- 6. re-running 422 changes nothing ----------
  -- 422's only data statement, word for word; its DDL is re-applied by
  -- the stack replay (twice) before this file runs.
  SELECT count(*) INTO i FROM submission_groups WHERE id IN (g1, g2, g3, g4, g5, g6) AND approved_at IS NOT NULL;
  t2 := (SELECT approved_at FROM submission_groups WHERE id = g3);
  UPDATE public.submission_groups
     SET approved_at = coalesce(submission_status_at, now())
   WHERE status = 'ACTIVE'
     AND approved_at IS NULL
     AND public.case_status_key(submission_status) = 'APPROVED';
  failed := array_append(failed, pg_temp.vfa_ok((SELECT count(*) FROM submission_groups
    WHERE id IN (g1, g2, g3, g4, g5, g6) AND approved_at IS NOT NULL) = i
    AND (SELECT approved_at FROM submission_groups WHERE id = g1) = t1
    AND (SELECT approved_at FROM submission_groups WHERE id = g3) = t2
    AND (SELECT approved_at IS NULL FROM submission_groups WHERE id = g5),
    're-run: nothing stamped or moved')); n := n + 1;
  -- The backfill's one job: an ACTIVE group already at Approved, unstamped.
  UPDATE submission_groups SET submission_status = 'Approved', submission_status_at = '2026-12-05 10:00:00+00' WHERE id = g4;
  UPDATE submission_groups SET approved_at = NULL WHERE id = g4;
  UPDATE public.submission_groups
     SET approved_at = coalesce(submission_status_at, now())
   WHERE status = 'ACTIVE'
     AND approved_at IS NULL
     AND public.case_status_key(submission_status) = 'APPROVED';
  failed := array_append(failed, pg_temp.vfa_ok((SELECT approved_at = '2026-12-05 10:00:00+00'::timestamptz
    FROM submission_groups WHERE id = g4), 'backfill: an unstamped ACTIVE Approved group')); n := n + 1;

  RAISE EXCEPTION 'VFA_ROLLBACK';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'VFA_ROLLBACK' THEN RAISE; END IF;
  END;

  failed := array_remove(failed, NULL);
  IF n < 20 THEN RAISE EXCEPTION 'verify-sg-approved-at: only % checks ran', n; END IF;
  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-sg-approved-at: % of % failed: %', cardinality(failed), n, array_to_string(failed, '; ');
  END IF;
  RAISE NOTICE 'verify-sg-approved-at: % checks passed', n;
END $verify$;
