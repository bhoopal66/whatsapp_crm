-- ============================================================
-- 391_whatsapp_reconnect_reminders.sql — remind a staff member whose own
-- WhatsApp (a personal OpenWA number, 190) stays disconnected to scan the
-- QR again, twice a day, until it is connected.
--
-- channel-health.ts rings the holder once, on the transition. While the
-- number stays down, lib/whatsapp/reconnect-reminders.ts (automations
-- cron) rings them again at 10:00 and 15:00 in the workspace's time zone.
--
--  1. Bell type 'whatsapp_reconnect_reminder' in notifications_type_check;
--     push_bell_url opens Settings -> Profile (My WhatsApp), like a
--     personal number's channel_disconnected (295). push_preferences.kinds
--     is not checked in SQL (109): nothing to widen there.
--  2. whatsapp_reconnect_reminders: one row per number per slot
--     ('2026-12-04T10'). The runner inserts it before the bell; only the
--     insert that wins rings, so overlapping ticks, restarts and several
--     app processes send one reminder per slot. Service role only.
--
-- The constraint and the function are changed by a line, not restated (as
-- 293, 295). Re-running 308 puts the old push_bell_url back: re-run 391.
-- Apply after 384, before the build. Additive for the previous build.
-- Re-runnable. verify-reconnect-reminders.sql.
-- ============================================================

SET lock_timeout = '5s';

-- Precondition, before any change. As 130: the check stores the
-- refusal and makes the session read-only without raising (so it
-- persists under autocommit), the next statement raises it; a plain
-- `psql -f` carries on and the read-only session refuses every later
-- statement.
DO $$
DECLARE
  v_refusal text := '';
BEGIN
  -- to_regclass / to_regprocedure, not casts: a cast to a missing object
  -- throws while the statement is planned, before the refusal is stored.
  IF to_regprocedure('public.push_bell_url(public.notifications)') IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = to_regclass('public.notifications')
                     AND conname = 'notifications_type_check') THEN
    v_refusal := '391: notifications_type_check or push_bell_url is not as 308 left it';
  ELSIF position('WHEN n.type = ''work_handed_over'' THEN' IN
                 pg_get_functiondef(to_regprocedure('public.push_bell_url(public.notifications)'))) = 0 THEN
    v_refusal := '391: notifications_type_check or push_bell_url is not as 308 left it';
  END IF;
  PERFORM set_config('rr391.refusal', v_refusal, false);
  IF v_refusal <> '' THEN
    PERFORM set_config('default_transaction_read_only', 'on', false);
  END IF;
END $$;

DO $$ BEGIN
  IF coalesce(current_setting('rr391.refusal', true), '') <> '' THEN
    RAISE EXCEPTION '391 refused, nothing changed (this session is now read-only; reconnect): %',
      current_setting('rr391.refusal')
      USING ERRCODE = 'object_not_in_prerequisite_state';
  END IF;
END $$;

-- ---------- 1: the bell type and where it leads ----------

DO $$
DECLARE
  v_def  text := (SELECT pg_get_constraintdef(oid) FROM pg_constraint
                   WHERE conrelid = 'public.notifications'::regclass AND conname = 'notifications_type_check');
  v_fn   text := pg_get_functiondef('public.push_bell_url(public.notifications)'::regprocedure);
  v_list text;
BEGIN
  -- Every type the constraint has now, plus ours (as 274, 282, 293).
  IF position('''whatsapp_reconnect_reminder''' IN v_def) = 0 THEN
    SELECT string_agg(quote_literal(x), ', ') INTO v_list
      FROM (SELECT DISTINCT q.m[1] AS x FROM regexp_matches(v_def, '''([^'']+)''', 'g') AS q(m)
            UNION SELECT 'whatsapp_reconnect_reminder') vals;
    ALTER TABLE public.notifications DROP CONSTRAINT notifications_type_check;
    EXECUTE format('ALTER TABLE public.notifications ADD CONSTRAINT notifications_type_check CHECK (type IN (%s)) NOT VALID', v_list);
    ALTER TABLE public.notifications VALIDATE CONSTRAINT notifications_type_check;
  END IF;
  -- Always the holder's own reminder: their profile tab, any role.
  -- Pairs with hrefFor in src/lib/notifications/target.ts.
  IF position('whatsapp_reconnect_reminder' IN v_fn) = 0 THEN
    EXECUTE replace(v_fn, 'WHEN n.type = ''work_handed_over'' THEN',
      'WHEN n.type = ''whatsapp_reconnect_reminder'' THEN
      RETURN ''/settings?tab=profile'';
    WHEN n.type = ''work_handed_over'' THEN');
  END IF;
END $$;

-- ---------- 2: one reminder per number per slot ----------

CREATE TABLE IF NOT EXISTS public.whatsapp_reconnect_reminders (
  config_id  uuid NOT NULL REFERENCES public.whatsapp_config(id) ON DELETE CASCADE,
  -- The slot's local date and hour, '2026-12-04T10' (reconnect-reminders.ts).
  slot_key   text NOT NULL CHECK (slot_key ~ '^\d{4}-\d{2}-\d{2}T\d{2}$'),
  account_id uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  -- The holder reminded (auth user id); kept with the row for the audit.
  user_id    uuid NOT NULL,
  sent_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (config_id, slot_key)
);

COMMENT ON TABLE public.whatsapp_reconnect_reminders IS
  'Reconnect reminders sent for a disconnected personal WhatsApp number, one per slot; the primary key is the once-only claim. Service role only. Migration 391.';

CREATE INDEX IF NOT EXISTS whatsapp_reconnect_reminders_sent_at
  ON public.whatsapp_reconnect_reminders (sent_at);

ALTER TABLE public.whatsapp_reconnect_reminders ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE public.whatsapp_reconnect_reminders FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, DELETE ON TABLE public.whatsapp_reconnect_reminders TO service_role;

RESET lock_timeout;

NOTIFY pgrst, 'reload schema';
