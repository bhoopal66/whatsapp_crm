-- ============================================================
-- 473: a deal's forecast category, and a stage's win probability.
--
-- A forecast had to guess which open deals a rep stands behind: Taamul
-- kept no forecast category and no probability, so the sales plugin's
-- forecast and pipeline reviews could only weigh deals by stage name.
--
--   deals.forecast_category        the rep's call on an open deal:
--                                  pipeline / best_case / commit /
--                                  omitted. NULL: not set.
--   pipeline_stages.win_probability  how likely a deal at this stage is
--                                  to be won, 0-100 (%). NULL: not set.
--                                  A weighted pipeline multiplies a
--                                  deal's value by its stage's.
--
-- Both are fixed words and numbers, nothing personal. Who may write
-- them is who may write the deal or the stage (their own row rules):
-- nothing new to grant. A won or lost deal keeps its category; readers
-- count only open deals.
--
-- Re-runnable: ADD COLUMN IF NOT EXISTS / DROP CONSTRAINT IF EXISTS.
-- Asserted by supabase/ci/verify-deal-forecast.sql.
-- ============================================================

SET lock_timeout = '5s';

ALTER TABLE public.deals ADD COLUMN IF NOT EXISTS forecast_category text NULL;
ALTER TABLE public.pipeline_stages ADD COLUMN IF NOT EXISTS win_probability smallint NULL;

ALTER TABLE public.deals
  DROP CONSTRAINT IF EXISTS deals_forecast_category_check,
  ADD CONSTRAINT deals_forecast_category_check
    CHECK (forecast_category IS NULL OR forecast_category IN
      ('pipeline', 'best_case', 'commit', 'omitted'));

ALTER TABLE public.pipeline_stages
  DROP CONSTRAINT IF EXISTS pipeline_stages_win_probability_check,
  ADD CONSTRAINT pipeline_stages_win_probability_check
    CHECK (win_probability IS NULL OR win_probability BETWEEN 0 AND 100);

COMMENT ON COLUMN public.deals.forecast_category IS
  'The rep''s forecast call on the deal (473): pipeline, best_case, commit or omitted. NULL: not set.';
COMMENT ON COLUMN public.pipeline_stages.win_probability IS
  'How likely a deal at this stage is to be won, 0-100 % (473). NULL: not set.';

RESET lock_timeout;
