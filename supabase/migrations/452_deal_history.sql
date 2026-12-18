-- ============================================================
-- 452: a deal's change history.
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
--   * One writer: deals_history_log, an AFTER INSERT OR UPDATE trigger
--     (SECURITY DEFINER, so it writes whatever role changed the deal).
--     No client may insert, change or delete a row.
--   * changed_by is auth.uid() of the session that made the change; NULL
--     for the service role (the public API, automations, the chat-tag
--     trigger acting for nobody).
--   * Read: a row is visible exactly when its deal is (the SELECT policy
--     asks the deals table, so deals' own row rules decide).
--   * No customer text: ids, statuses, dates and amounts only, so the
--     table is NOT_PERSONAL in the privacy map. Deleting a deal deletes
--     its history (ON DELETE CASCADE).
--
-- Deals that existed before 452 have history from their first change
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
  'One row per change of a deal''s stage, status, expected close date or value (452). Written only by deals_history_log; read when the deal is readable.';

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

CREATE OR REPLACE FUNCTION public.deals_history_log()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  who uuid := auth.uid();
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO deal_history (account_id, deal_id, field, from_value, to_value, changed_by)
    SELECT NEW.account_id, NEW.id, f, NULL, v, who
      FROM (VALUES
        ('stage', NEW.stage_id::text),
        ('status', NEW.status),
        ('close_date', NEW.expected_close_date::text),
        ('value', NEW.value::text)
      ) AS c(f, v)
     WHERE v IS NOT NULL;
    RETURN NULL;
  END IF;

  INSERT INTO deal_history (account_id, deal_id, field, from_value, to_value, changed_by)
  SELECT NEW.account_id, NEW.id, f, o, v, who
    FROM (VALUES
      ('stage', OLD.stage_id::text, NEW.stage_id::text),
      ('status', OLD.status, NEW.status),
      ('close_date', OLD.expected_close_date::text, NEW.expected_close_date::text),
      ('value', OLD.value::text, NEW.value::text)
    ) AS c(f, o, v)
   WHERE o IS DISTINCT FROM v;
  RETURN NULL;
END $$;

REVOKE ALL ON FUNCTION public.deals_history_log() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS deals_history_log ON public.deals;
CREATE TRIGGER deals_history_log
  AFTER INSERT OR UPDATE ON public.deals
  FOR EACH ROW EXECUTE FUNCTION public.deals_history_log();

RESET lock_timeout;
