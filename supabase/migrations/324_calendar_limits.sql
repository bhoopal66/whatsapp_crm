-- 324: what a calendar row may ask of the app.
--
-- Any staff login may insert calendar_events through its own database
-- session, past the API's checks, and the app expands every workspace's
-- series each minute. 1. A repeat rule is one the app makes: daily, weekly,
-- monthly or yearly with the parts it knows (FREQ=HOURLY;BYHOUR=24 never
-- ends in rrule.js; src/lib/calendar/recurrence.ts refuses it as well).
-- 2. A person has at most 300 running series, a series 1,000 cancelled
-- dates. 3. calendar_cancel_occurrence took any moment and rang every
-- attendee for each: the date must lie inside the series, and one person
-- cancels at most 60 an hour.
--
-- Existing rows are not changed; the checks are validated when none breaks
-- them. RESTATES calendar_cancel_occurrence (278): re-run 324 after 278.
-- Needs 084, 278. Safe to run twice. supabase/ci/verify-calendar-limits.sql.

SET lock_timeout = '5s';

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND (rolsuper OR rolbypassrls)) THEN
    RAISE EXCEPTION '324 must be applied by a superuser or BYPASSRLS role';
  END IF;
  IF to_regprocedure('public.calendar_series_for_cancel(uuid)') IS NULL
     OR to_regprocedure('public.edge_rate_check(text,text,integer,integer,timestamptz)') IS NULL THEN
    RAISE EXCEPTION '324: apply 084 and 278 first';
  END IF;
END $$;

-- ---------- 1. Rules ----------
ALTER TABLE public.calendar_events DROP CONSTRAINT IF EXISTS calendar_events_rrule_check;
ALTER TABLE public.calendar_events ADD CONSTRAINT calendar_events_rrule_check CHECK (
  rrule IS NULL OR (
    char_length(rrule) <= 500
    AND rrule ~ '^FREQ=(DAILY|WEEKLY|MONTHLY|YEARLY)(;(INTERVAL|COUNT|UNTIL|BYDAY|BYMONTHDAY|BYMONTH|BYSETPOS|WKST)=[A-Z0-9,+-]+)*$'
  )
) NOT VALID;

-- ---------- 2. How many ----------
ALTER TABLE public.calendar_events DROP CONSTRAINT IF EXISTS calendar_events_exdates_check;
ALTER TABLE public.calendar_events ADD CONSTRAINT calendar_events_exdates_check CHECK (
  cardinality(exdates) <= 1000
  AND NOT ('infinity'::timestamptz = ANY (exdates)) AND NOT ('-infinity'::timestamptz = ANY (exdates))
) NOT VALID;

DO $$
DECLARE c text;
BEGIN
  FOREACH c IN ARRAY ARRAY['calendar_events_rrule_check', 'calendar_events_exdates_check'] LOOP
    BEGIN
      EXECUTE format('ALTER TABLE public.calendar_events VALIDATE CONSTRAINT %I', c);
    EXCEPTION WHEN check_violation THEN
      RAISE NOTICE '324: some events break %: it holds for new writes only', c;
    END;
  END LOOP;
END $$;

CREATE OR REPLACE FUNCTION public.calendar_series_cap()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF auth.uid() IS NULL OR NEW.rrule IS NULL OR NEW.status <> 'confirmed'
     OR (TG_OP = 'UPDATE' AND OLD.rrule IS NOT NULL AND OLD.status = 'confirmed') THEN
    RETURN NEW;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended('calendar_series:' || NEW.account_id || NEW.created_by, 0));
  IF (SELECT count(*) FROM public.calendar_events e
       WHERE e.account_id = NEW.account_id AND e.created_by = NEW.created_by
         AND e.rrule IS NOT NULL AND e.status = 'confirmed' AND e.id <> NEW.id
         AND (e.series_end_at IS NULL OR e.series_end_at > now())) >= 300 THEN
    RAISE EXCEPTION 'You have too many repeating events; end some first'
      USING ERRCODE = '23514', HINT = 'TOO_MANY_SERIES';
  END IF;
  RETURN NEW;
END;
$function$;
REVOKE EXECUTE ON FUNCTION public.calendar_series_cap() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS calendar_series_cap ON public.calendar_events;
CREATE TRIGGER calendar_series_cap BEFORE INSERT OR UPDATE OF rrule, status, created_by ON public.calendar_events
  FOR EACH ROW EXECUTE FUNCTION public.calendar_series_cap();

-- ---------- 3. Cancelling a date ----------
CREATE OR REPLACE FUNCTION public.calendar_cancel_occurrence(
  p_event uuid, p_expected timestamptz, p_occurrence_start timestamptz)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path TO 'public', 'pg_temp'
AS $function$
DECLARE
  v_series calendar_events;
BEGIN
  v_series := calendar_series_for_cancel(p_event);
  IF p_occurrence_start IS NULL OR NOT isfinite(p_occurrence_start)
     OR p_occurrence_start < v_series.start_at
     OR (v_series.series_end_at IS NOT NULL AND p_occurrence_start > v_series.series_end_at) THEN
    RAISE EXCEPTION 'invalid_occurrence' USING ERRCODE = '22023';
  END IF;
  -- Already cancelled: nothing to do, nobody rung twice.
  IF p_occurrence_start = ANY (v_series.exdates) THEN
    RETURN;
  END IF;
  IF v_series.updated_at IS DISTINCT FROM p_expected THEN
    RAISE EXCEPTION 'stale' USING ERRCODE = 'P0001';
  END IF;
  -- Each one rings every attendee.
  IF NOT (SELECT r.allowed FROM edge_rate_check('calendar.cancel', auth.uid()::text, 60, 3600000) r) THEN
    RAISE EXCEPTION 'too_many_cancellations' USING ERRCODE = '54000';
  END IF;

  UPDATE calendar_events SET exdates = array_append(exdates, p_occurrence_start)
   WHERE id = p_event;

  IF v_series.status = 'confirmed'
     AND NOT calendar_span_over(p_occurrence_start, p_occurrence_start + (v_series.end_at - v_series.start_at),
                                v_series.all_day) THEN
    BEGIN
      INSERT INTO notifications (account_id, user_id, type, actor_user_id, title, body, meta)
      SELECT v_series.account_id, a.user_id, 'calendar_cancelled', auth.uid(), v_series.title,
             'Cancelled · was ' || calendar_time_label(v_series.account_id, p_occurrence_start, v_series.all_day, v_series.time_zone),
             jsonb_build_object('event_id', v_series.id, 'occurrence_start', p_occurrence_start)
        FROM calendar_event_attendees a
       WHERE a.event_id = v_series.id
         AND a.user_id IS DISTINCT FROM auth.uid();
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'Failed to create the calendar notification for event %: %', v_series.id, SQLERRM;
    END;
  END IF;
END;
$function$;

RESET lock_timeout;
