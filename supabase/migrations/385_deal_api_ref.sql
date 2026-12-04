-- ============================================================
-- 385: deals created through the public API, at most once per key.
--
-- POST /api/v1/deals (scope deals:write) stores the request's
-- idempotency key as deals.api_ref ('key:<idempotency key>'), so a
-- retried request finds the deal it created instead of opening a second
-- one, as 379 does for tasks with tasks.source_ref.
--
--   * api_ref is NULL for every deal made in the app, by a trigger
--     (create_deals_for_chat_tag) or by an automation.
--   * UNIQUE (account_id, api_ref) is a plain constraint, not a partial
--     index, because PostgREST's on_conflict cannot target a partial
--     index (085's note); NULLs never collide.
--   * Only the service role writes it. deals_api_ref_guard keeps a
--     member's insert or update from setting or changing it, so nobody
--     can plant a deal under a key an integration is about to use.
--
-- Re-runnable: IF NOT EXISTS / DROP ... IF EXISTS throughout.
-- Asserted by supabase/ci/verify-deal-api-ref.sql.
-- ============================================================

ALTER TABLE public.deals ADD COLUMN IF NOT EXISTS api_ref text NULL;

ALTER TABLE public.deals DROP CONSTRAINT IF EXISTS deals_api_ref_check;
ALTER TABLE public.deals ADD CONSTRAINT deals_api_ref_check
  CHECK (api_ref IS NULL OR char_length(api_ref) BETWEEN 1 AND 210);

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conname = 'deals_api_ref_key'
                    AND conrelid = 'public.deals'::regclass) THEN
    ALTER TABLE public.deals ADD CONSTRAINT deals_api_ref_key UNIQUE (account_id, api_ref);
  END IF;
END $$;

COMMENT ON COLUMN public.deals.api_ref IS
  'The idempotency key of the POST /api/v1/deals request that created this deal (385); NULL otherwise. Service role only (deals_api_ref_guard).';

CREATE OR REPLACE FUNCTION public.deals_api_ref_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public, pg_temp
AS $$
BEGIN
  IF current_user IN ('authenticated', 'anon') THEN
    IF TG_OP = 'INSERT' THEN
      NEW.api_ref := NULL;
    ELSE
      NEW.api_ref := OLD.api_ref;
    END IF;
  END IF;
  RETURN NEW;
END $$;

REVOKE ALL ON FUNCTION public.deals_api_ref_guard() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS deals_api_ref_guard ON public.deals;
CREATE TRIGGER deals_api_ref_guard
  BEFORE INSERT OR UPDATE OF api_ref ON public.deals
  FOR EACH ROW EXECUTE FUNCTION public.deals_api_ref_guard();
