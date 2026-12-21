-- 332: a row a person writes is of a sane size and a sane date.
--
-- A signed-in person may write some tables through their own database session,
-- past the routes that check the values. A megabyte in tasks.meta travelled
-- with every colleague's task list; a date of 'infinity' or the year 20000
-- made a screen, or a job that reads every workspace's rows, throw; 'NaN' spoils
-- a sum. One trigger on those tables, for such sessions only (the server's own
-- writes and SECURITY DEFINER functions check for themselves): the row as text
-- is held to a size, dates lie between 1900 and 2200, numbers are numbers. And
-- a person's task does not carry a system task's reference; their own two kinds
-- are recycle: (251) and call-step: (463, which restates this function).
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
     AND (v_row ->> 'source_ref') IS NOT NULL AND (v_row ->> 'source_ref') !~ '^(recycle|call-step):' THEN
    RAISE EXCEPTION 'A task''s reference is the system''s'
      USING ERRCODE = '42501', HINT = 'SYSTEM_REFERENCE';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.session_row_sane() FROM PUBLIC, anon, authenticated;

-- Table, and the bytes its row may take as JSON text. One statement each:
-- together they would hold fifty tables at once.
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.account_invitations
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('4096');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.accounts
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('32768');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.ai_insight_settings
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.ai_knowledge_chunks
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('262144');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.ai_knowledge_documents
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('16777216');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.ai_knowledge_gaps
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.api_keys
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('16384');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.bank_guest_policies
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.broadcast_drafts
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('8388608');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.broadcast_recipients
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.broadcasts
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('8388608');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.calendar_event_attendees
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('4096');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.calendar_events
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('131072');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.chat_tags
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('16384');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.contact_custom_values
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.contact_notes
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.contacts
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.conversation_notes
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.conversations
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('262144');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.custom_fields
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.deal_room_settings
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.deals
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.journey_settings
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('131072');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.kb_entries
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('262144');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.kb_imports
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('4194304');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.meeting_invitees
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('4096');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.meetings
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.message_reactions
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('4096');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.message_templates
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('262144');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.notifications
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.pbx_bank_numbers
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('8192');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.pbx_settings
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.pipeline_stages
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('16384');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.pipelines
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('16384');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.profiles
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.push_preferences
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('8192');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.saved_views
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.tasks
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('32768');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.team_activity_new_chat_notice
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.team_activity_settings
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.team_members
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('4096');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.teams
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('16384');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.ts_account_settings
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('262144');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.ts_label
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('65536');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.ts_policy
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('262144');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.voice_note_subjects
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('16384');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.webhook_endpoints
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('32768');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.whatsapp_channel_members
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('4096');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.whatsapp_channel_teams
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('4096');
CREATE OR REPLACE TRIGGER aa_session_row_sane BEFORE INSERT OR UPDATE ON public.whatsapp_routes
  FOR EACH ROW EXECUTE FUNCTION public.session_row_sane('16384');

RESET lock_timeout;
