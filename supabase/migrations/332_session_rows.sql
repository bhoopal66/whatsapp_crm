-- 332: a row a person writes is of a sane size and a sane date.
--
-- A signed-in person may write some tables through their own database session,
-- past the routes that check the values. A megabyte in tasks.meta travelled
-- with every colleague's task list; a date of 'infinity' or the year 20000
-- made a screen, or a job that reads every workspace's rows, throw; 'NaN' spoils
-- a sum. One trigger on those tables, for such sessions only (the server's own
-- writes and SECURITY DEFINER functions check for themselves): the row as text
-- is held to a size, dates lie between 1900 and 2200, numbers are numbers. And
-- a person's task does not carry a system task's reference.
--
-- Nothing is checked on rows that exist until a person changes them. Safe to
-- run twice; a new table a session may write is added to the list below.
-- supabase/ci/verify-session-rows.sql asserts it, and that no such table is
-- missing.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '332 must be applied by a superuser or BYPASSRLS role';
  END IF;
END $$;

CREATE OR REPLACE FUNCTION public.session_row_sane()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
DECLARE
  v_row jsonb;
  v_bad text;
BEGIN
  IF current_user NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;
  END IF;
  v_row := pg_catalog.to_jsonb(NEW);
  IF pg_catalog.octet_length(v_row::text) > TG_ARGV[0]::integer THEN
    RAISE EXCEPTION 'This is too long to save'
      USING ERRCODE = '22001', HINT = 'ROW_TOO_LARGE';
  END IF;
  SELECT a.attname INTO v_bad
    FROM pg_catalog.pg_attribute a
   WHERE a.attrelid = TG_RELID AND a.attnum > 0 AND NOT a.attisdropped
     AND pg_catalog.jsonb_typeof(v_row -> a.attname::text) = 'string'
     AND CASE
           WHEN a.atttypid IN ('timestamptz'::regtype, 'timestamp'::regtype, 'date'::regtype)
             THEN (v_row ->> a.attname::text) !~ '^(19|20|21)[0-9]{2}-'
                  OR (v_row ->> a.attname::text) ~ 'BC$'
           WHEN a.atttypid IN ('numeric'::regtype, 'float8'::regtype, 'float4'::regtype)
             THEN true  -- a number is a JSON number; NaN and Infinity are not
           ELSE false
         END
   LIMIT 1;
  IF v_bad IS NOT NULL THEN
    RAISE EXCEPTION 'The value of % cannot be saved', v_bad
      USING ERRCODE = '22008', HINT = 'VALUE_OUT_OF_RANGE';
  END IF;
  IF TG_TABLE_NAME = 'tasks' AND TG_OP = 'INSERT'
     AND (v_row ->> 'source_ref') IS NOT NULL AND (v_row ->> 'source_ref') !~ '^recycle:' THEN
    RAISE EXCEPTION 'A task''s reference is the system''s'
      USING ERRCODE = '42501', HINT = 'SYSTEM_REFERENCE';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.session_row_sane() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    -- table, bytes of the row as JSON text
    ('account_invitations', 4096), ('accounts', 32768), ('ai_insight_settings', 65536),
    ('ai_knowledge_chunks', 262144), ('ai_knowledge_documents', 16777216), ('ai_knowledge_gaps', 65536),
    ('api_keys', 16384), ('bank_guest_policies', 65536), ('broadcast_drafts', 8388608),
    ('broadcast_recipients', 65536), ('broadcasts', 8388608), ('calendar_event_attendees', 4096),
    ('calendar_events', 131072), ('chat_tags', 16384), ('contact_custom_values', 65536),
    ('contact_notes', 65536), ('contacts', 65536), ('conversation_notes', 65536), ('conversations', 262144),
    ('custom_fields', 65536), ('deal_room_settings', 65536), ('deals', 65536), ('journey_settings', 131072),
    ('kb_entries', 262144), ('kb_imports', 4194304), ('meeting_invitees', 4096), ('meetings', 65536),
    ('message_reactions', 4096), ('message_templates', 262144), ('notifications', 65536),
    ('pbx_bank_numbers', 8192), ('pbx_settings', 65536), ('pipeline_stages', 16384), ('pipelines', 16384),
    ('profiles', 65536), ('push_preferences', 8192), ('saved_views', 65536), ('tasks', 32768),
    ('team_activity_new_chat_notice', 65536), ('team_activity_settings', 65536), ('team_members', 4096),
    ('teams', 16384), ('ts_account_settings', 262144), ('ts_label', 65536), ('ts_policy', 262144),
    ('voice_note_subjects', 16384), ('webhook_endpoints', 32768), ('whatsapp_channel_members', 4096),
    ('whatsapp_channel_teams', 4096), ('whatsapp_routes', 16384)
  ) AS t(tbl, bytes) LOOP
    IF to_regclass('public.' || r.tbl) IS NULL THEN
      RAISE NOTICE '332: no table %', r.tbl;
      CONTINUE;
    END IF;
    EXECUTE format('DROP TRIGGER IF EXISTS aa_session_row_sane ON public.%I', r.tbl);
    EXECUTE format('CREATE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.%I '
                   'FOR EACH ROW EXECUTE FUNCTION public.session_row_sane(%L)', r.tbl, r.bytes);
  END LOOP;
END $$;

RESET lock_timeout;
