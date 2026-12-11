-- ============================================================
-- 416: when a deal entered its stage, and when it was closed.
--
-- Pipeline reviews ask "how long has this deal sat in its stage?" and
-- forecasts "when was it won?". Neither was recorded: updated_at moves
-- on any edit (a note, a value), so it answers neither.
--
--   * deals.stage_entered_at: the time the deal arrived at its current
--     stage (created there, or moved there, including a move to another
--     pipeline).
--   * deals.closed_at: the time it was marked won or lost; NULL while it
--     is open. Reopened, it is cleared; won then lost, it is the later
--     time.
--
-- One writer: deals_stage_dates (BEFORE INSERT OR UPDATE), for every
-- role, the service role included. Whatever a client sends for either
-- column is replaced, so nobody can back-date a deal. The trigger is
-- named zz_ so it runs after the other BEFORE triggers on deals and
-- reads the stage and status they leave.
--
-- Deals that existed before 416 have no record: both columns stay NULL
-- until the deal next moves stage (stage_entered_at) or is next closed
-- (closed_at). Nothing is guessed from updated_at.
--
-- clock_timestamp(), not now(): two moves in one transaction get two
-- times, and the verify file can see them.
--
-- Re-runnable: IF NOT EXISTS / CREATE OR REPLACE / DROP ... IF EXISTS.
-- Asserted by supabase/ci/verify-deal-stage-dates.sql.
-- ============================================================

SET lock_timeout = '5s';

ALTER TABLE public.deals ADD COLUMN IF NOT EXISTS stage_entered_at timestamptz NULL;
ALTER TABLE public.deals ADD COLUMN IF NOT EXISTS closed_at timestamptz NULL;

COMMENT ON COLUMN public.deals.stage_entered_at IS
  'When the deal arrived at its current stage (416). NULL for a deal that has not moved since before 416. Written only by deals_stage_dates.';
COMMENT ON COLUMN public.deals.closed_at IS
  'When the deal was marked won or lost (416); NULL while open, and for a deal closed before 416. Written only by deals_stage_dates.';

CREATE OR REPLACE FUNCTION public.deals_stage_dates()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.stage_entered_at := clock_timestamp();
    NEW.closed_at := CASE WHEN NEW.status IN ('won', 'lost')
                          THEN clock_timestamp() END;
    RETURN NEW;
  END IF;

  IF NEW.stage_id IS DISTINCT FROM OLD.stage_id THEN
    NEW.stage_entered_at := clock_timestamp();
  ELSE
    NEW.stage_entered_at := OLD.stage_entered_at;
  END IF;

  IF NEW.status NOT IN ('won', 'lost') THEN
    NEW.closed_at := NULL;
  ELSIF NEW.status IS DISTINCT FROM OLD.status THEN
    NEW.closed_at := clock_timestamp();
  ELSE
    NEW.closed_at := OLD.closed_at;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public.deals_stage_dates() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS zz_deals_stage_dates ON public.deals;
CREATE TRIGGER zz_deals_stage_dates
  BEFORE INSERT OR UPDATE ON public.deals
  FOR EACH ROW EXECUTE FUNCTION public.deals_stage_dates();

-- A pipeline review lists a stage's deals oldest arrival first.
CREATE INDEX IF NOT EXISTS idx_deals_stage_entered
  ON public.deals (account_id, stage_id, stage_entered_at);

RESET lock_timeout;
