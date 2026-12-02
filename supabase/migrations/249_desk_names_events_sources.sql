-- ============================================================
-- 249_desk_names_events_sources.sql — names and history for the desk screens.
--
-- Three READ-ONLY service-role functions that close gaps the release/036
-- screens reported. Each is new: no earlier migration's function is
-- restated, so re-applying 220 or 231 never undoes this.
--
--  * desk_uploader_names(actor, account, items[]): the uploader's display
--    name for queue items, so a sorter reads "Omar did not say which case"
--    instead of "The uploader". Only for an item the actor uploaded or one
--    still waiting in a queue they sort (220's intake_scope_ok); any other
--    id is simply absent from the answer.
--  * desk_recent_events(actor, account, limit): the last few intake events
--    the actor may see (their own uploads, items waiting in a queue they
--    sort, items filed to a case they can read), for the desk's live list.
--    At most 20; no file names of other people's unreadable cases.
--  * desk_file_sources(actor, account, customer): who registered each file
--    of a company's cases and where the document came from ('chat' or
--    'submission_group', 178's source), for the Companies view. Only cases
--    the actor can read (case_can_read) of a company they can read.
--
-- PRIVILEGES: SECURITY DEFINER, search_path '', service_role only. Apply as
-- a superuser or BYPASSRLS role (they read RLS-forced desk tables).
-- Re-runnable. Asserted by supabase/ci/verify-desk-names-events.sql.
-- ============================================================

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '249 must be applied by a superuser or BYPASSRLS role (the desk functions read RLS-forced tables)';
  END IF;
  IF to_regprocedure('public.intake_scope_ok(uuid, uuid, text)') IS NULL
     OR to_regprocedure('public.desk_customer_can_read(uuid, uuid, uuid)') IS NULL THEN
    RAISE EXCEPTION '249 needs migrations 220 and 231 applied first';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.desk_person_name(p_account uuid, p_user uuid)
RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT coalesce(nullif(btrim(p.full_name), ''), nullif(split_part(p.email, '@', 1), ''))
    FROM public.profiles p
   WHERE p.user_id = p_user AND p.account_id = p_account
   LIMIT 1
$$;

CREATE OR REPLACE FUNCTION public.desk_uploader_names(p_actor uuid, p_account uuid, p_items uuid[])
RETURNS TABLE (item_id uuid, uploader_name text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF public.case_account_role(p_account, p_actor) IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT i.id, public.desk_person_name(p_account, i.uploaded_by)
      FROM public.intake_items i
     WHERE i.account_id = p_account
       AND i.id = ANY (coalesce(p_items, '{}'::uuid[]))
       AND (i.uploaded_by = p_actor
            OR (i.state = 'untagged' AND public.intake_scope_ok(p_actor, p_account, i.queue_bank_code)));
END;
$$;

CREATE OR REPLACE FUNCTION public.desk_recent_events(p_actor uuid, p_account uuid, p_limit integer DEFAULT 5)
RETURNS TABLE (at timestamptz, state text, case_number text, doc_key text, kind text, person_name text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF public.case_account_role(p_account, p_actor) IS NULL THEN
    RETURN;
  END IF;
  RETURN QUERY
    SELECT e.at, e.state, k.case_number, coalesce(i.filed_doc_key, i.doc_key),
           coalesce(i.filed_kind, i.kind), public.desk_person_name(p_account, i.uploaded_by)
      FROM public.intake_item_events e
      JOIN public.intake_items i ON i.id = e.item_id AND i.account_id = p_account
      LEFT JOIN public.cases k ON k.id = e.case_id AND k.account_id = p_account
     WHERE i.uploaded_by = p_actor
        OR (e.state = 'untagged' AND i.state = 'untagged'
            AND public.intake_scope_ok(p_actor, p_account, i.queue_bank_code))
        OR (e.case_id IS NOT NULL AND public.case_can_read(e.case_id, p_actor))
     ORDER BY e.at DESC, e.id DESC
     LIMIT greatest(1, least(coalesce(p_limit, 5), 20));
END;
$$;

CREATE OR REPLACE FUNCTION public.desk_file_sources(p_actor uuid, p_account uuid, p_customer uuid)
RETURNS TABLE (file_id uuid, uploaded_by_name text, source text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
BEGIN
  IF NOT public.desk_customer_can_read(p_actor, p_account, p_customer) THEN
    PERFORM public.desk_refuse('desk_file_sources', 'CUSTOMER_NOT_FOUND', 'company not found');
  END IF;
  RETURN QUERY
    SELECT f.id, public.desk_person_name(p_account, f.registered_by), d.source
      FROM public.case_document_files f
      JOIN public.cases k ON k.id = f.case_id AND k.account_id = p_account AND k.desk_customer_id = p_customer
      JOIN public.customer_documents d ON d.id = f.customer_document_id
     WHERE public.case_can_read(k.id, p_actor);
END;
$$;

REVOKE ALL ON FUNCTION
  public.desk_person_name(uuid, uuid),
  public.desk_uploader_names(uuid, uuid, uuid[]),
  public.desk_recent_events(uuid, uuid, integer),
  public.desk_file_sources(uuid, uuid, uuid)
FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION
  public.desk_uploader_names(uuid, uuid, uuid[]),
  public.desk_recent_events(uuid, uuid, integer),
  public.desk_file_sources(uuid, uuid, uuid)
TO service_role;
