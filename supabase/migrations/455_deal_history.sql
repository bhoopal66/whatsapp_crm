-- ============================================================
-- 455: a deal's change history.
--
-- 416 records when a deal entered its stage and when it closed, but not
-- where it came from: a forecast cannot say "moved from Lead to Offer",
-- a slip review cannot see that the close date moved out twice, and a
-- loss review cannot see the stages a lost deal passed through.
--
-- deal_history keeps one row per change of the four fields a pipeline
-- review reads:
--   stage       stage_id (a move to another pipeline is a stage change)
--   status      open / won / lost
--   close_date  expected_close_date
--   value       value (the amount; currency is not tracked)
-- from_value / to_value hold the old and new values as text (an id, a
-- status, a YYYY-MM-DD date, a number), NULL for "none". A new deal gets
-- one row per field it starts with (from_value NULL).
--
--   * One writer: the AFTER INSERT OR UPDATE trigger deals_history_log, whose
--     function private.deals_history_log() is SECURITY DEFINER, so it
--     writes whatever role changed the deal.
--     No client may insert, change or delete a row.
--   * changed_by is auth.uid() of the session that made the change; NULL
--     for the service role (the public API, background jobs). A change a
--     person's own action sets off is theirs: tagging a chat Interested
--     makes its deal in that person's session, so the deal's first rows
--     name them.
--   * Read: a row is visible exactly when its deal is (the SELECT policy
--     asks the deals table, so deals' own row rules decide).
--   * No customer text: ids, statuses, dates and amounts only, so the
--     table is NOT_PERSONAL in the privacy map. Deleting a deal deletes
--     its history (ON DELETE CASCADE).
--
-- Deals that existed before 455 have history from their first change
-- after it.
--
-- Re-runnable: IF NOT EXISTS / CREATE OR REPLACE / DROP ... IF EXISTS.
-- Asserted by supabase/ci/verify-deal-history.sql.
-- ============================================================

SET lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS public.deal_history (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
  deal_id     uuid NOT NULL REFERENCES public.deals(id) ON DELETE CASCADE,
  field       text NOT NULL
    CHECK (field IN ('stage', 'status', 'close_date', 'value')),
  from_value  text NULL CHECK (from_value IS NULL OR char_length(from_value) <= 64),
  to_value    text NULL CHECK (to_value IS NULL OR char_length(to_value) <= 64),
  changed_by  uuid NULL,
  changed_at  timestamptz NOT NULL DEFAULT clock_timestamp()
);

COMMENT ON TABLE public.deal_history IS
  'One row per change of a deal''s stage, status, expected close date or value (455). Written only by deals_history_log; read when the deal is readable.';

CREATE INDEX IF NOT EXISTS idx_deal_history_deal
  ON public.deal_history (deal_id, changed_at);
CREATE INDEX IF NOT EXISTS idx_deal_history_account
  ON public.deal_history (account_id, changed_at);

ALTER TABLE public.deal_history ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.deal_history FROM PUBLIC, anon, authenticated;
GRANT SELECT ON public.deal_history TO authenticated;
GRANT ALL ON public.deal_history TO service_role;

DROP POLICY IF EXISTS deal_history_select ON public.deal_history;
CREATE POLICY deal_history_select ON public.deal_history
  FOR SELECT TO authenticated
  USING (EXISTS (SELECT 1 FROM public.deals d WHERE d.id = deal_history.deal_id));

-- The trigger's function is nobody's to call (407: such a function lives in
-- private), with an empty search_path and every name written in full. Dates
-- go through to_char, so the text is YYYY-MM-DD whatever the session's
-- DateStyle (a cast would follow it: 'SQL, DMY' writes 31/12/2026).
CREATE OR REPLACE FUNCTION private.deals_history_log()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  who uuid := auth.uid();
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.deal_history (account_id, deal_id, field, from_value, to_value, changed_by)
    SELECT NEW.account_id, NEW.id, f, NULL, v, who
      FROM (VALUES
        ('stage', NEW.stage_id::text),
        ('status', NEW.status),
        ('close_date', to_char(NEW.expected_close_date, 'YYYY-MM-DD')),
        ('value', NEW.value::text)
      ) AS c(f, v)
     WHERE v IS NOT NULL;
    RETURN NULL;
  END IF;

  INSERT INTO public.deal_history (account_id, deal_id, field, from_value, to_value, changed_by)
  SELECT NEW.account_id, NEW.id, f, o, v, who
    FROM (VALUES
      ('stage', OLD.stage_id::text, NEW.stage_id::text),
      ('status', OLD.status, NEW.status),
      ('close_date', to_char(OLD.expected_close_date, 'YYYY-MM-DD'), to_char(NEW.expected_close_date, 'YYYY-MM-DD')),
      ('value', OLD.value::text, NEW.value::text)
    ) AS c(f, o, v)
   WHERE o IS DISTINCT FROM v;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION private.deals_history_log() FROM PUBLIC, anon, authenticated, service_role;

DROP TRIGGER IF EXISTS deals_history_log ON public.deals;
CREATE TRIGGER deals_history_log
  AFTER INSERT OR UPDATE ON public.deals
  FOR EACH ROW EXECUTE FUNCTION private.deals_history_log();

-- The first version of this file (never applied in production) made the
-- function in public; a database that ran it keeps nothing of it.
DROP FUNCTION IF EXISTS public.deals_history_log();

RESET lock_timeout;
