-- 470: a campaign can be created through the public API.
--
-- POST /api/v1/broadcasts has never worked. Two faults in
-- create_broadcast_with_recipients (037, 038), which only that route calls:
--
--   * it answers a column contact_id, and its INSERT returned the table's
--     contact_id. To PL/pgSQL that name could be either, so it refused every
--     call ("column reference is ambiguous");
--   * the customers' template values came in as jsonb[]. A list of lists
--     arrives there as one two-dimensional array, which is unnested value by
--     value: each customer got a single value instead of their own list, and
--     the values left over became recipients without a customer. They come as
--     one jsonb now, which PostgREST hands over as it is.
--
-- The rest of the body is 038's: run this file again after that one.
--
-- Safe to run twice. supabase/ci/verify-api-campaign-create.sql asserts it.

-- Under the same names a second overload would leave the call ambiguous.
DROP FUNCTION IF EXISTS public.create_broadcast_with_recipients(
  UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB[]
);

CREATE OR REPLACE FUNCTION public.create_broadcast_with_recipients(
  p_account_id        UUID,
  p_user_id           UUID,
  p_name              TEXT,
  p_template_name     TEXT,
  p_template_language TEXT,
  p_total_recipients  INTEGER,
  p_contact_ids       UUID[],
  p_template_params   JSONB
)
RETURNS TABLE(broadcast_id UUID, recipient_id UUID, contact_id UUID)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_broadcast_id UUID;
BEGIN
  INSERT INTO broadcasts (
    account_id, user_id, name, template_name,
    template_language, status, total_recipients
  )
  VALUES (
    p_account_id, p_user_id, p_name, p_template_name,
    p_template_language, 'sending', p_total_recipients
  )
  RETURNING id INTO v_broadcast_id;

  -- The n-th customer with the n-th list. A shorter list of lists leaves
  -- NULL, which the resume path reads as "no params" — the same as a
  -- pre-038 row.
  RETURN QUERY
  WITH ins AS (
    INSERT INTO broadcast_recipients AS r (
      broadcast_id, contact_id, status, template_params
    )
    SELECT v_broadcast_id, t.cid, 'pending', p_template_params -> (t.n::int - 1)
    FROM unnest(p_contact_ids) WITH ORDINALITY AS t(cid, n)
    RETURNING r.id, r.contact_id
  )
  SELECT v_broadcast_id, ins.id, ins.contact_id
  FROM ins;
END;
$$;

-- As 038 has it: only the server creates one, after the key's own checks.
REVOKE ALL ON FUNCTION public.create_broadcast_with_recipients(UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.create_broadcast_with_recipients(UUID, UUID, TEXT, TEXT, TEXT, INTEGER, UUID[], JSONB) TO service_role;
