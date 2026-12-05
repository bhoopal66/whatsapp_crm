-- Regression check (all migrations): no stored credential is readable by
-- a client role. verify-secret-columns.sql (329) checks named tables by
-- trying the reads; this one scans the catalogue for every such column.
-- Every column in public whose name says it holds a secret (token,
-- secret, password, api key, an *_enc / *encrypted ciphertext,
-- credential, private key) must be closed to anon and authenticated,
-- on tables and views alike. The app reads them only on the service
-- role, and encrypts them first (lib/whatsapp/encryption.ts): ciphertext
-- a browser can fetch is still one key leak away from every credential.
--
-- A new column caught here either loses its client grant (REVOKE SELECT
-- (col) ... / column-level GRANTs that leave it out, as 285 does for
-- whatsapp_config) or, when it is not a credential, joins the allowed
-- list below with the reason. Reads the catalogue only; ONE statement.

DO $verify$
DECLARE
  failed TEXT[] := '{}';
  n INT := 0;
  r RECORD;
  -- table.column, and why a client may read it.
  allowed CONSTANT TEXT[] := ARRAY[
    -- The webhook URL's path token: admins only (pbx_connections_select,
    -- rank >= 4), and a push is still refused without the HMAC made with
    -- pbx_connection_secrets.webhook_secret_enc.
    'pbx_connections.webhook_path_token'
  ];
BEGIN
  FOR r IN
    SELECT c.table_name AS t, c.column_name AS col
      FROM information_schema.columns c
     WHERE c.table_schema = 'public'
       -- Only columns that can hold one (token counts are integers).
       AND c.data_type IN ('text', 'character varying', 'bytea', 'jsonb', 'json')
       AND c.column_name ~* '(token|secret|password|passwd|api_?key|_enc$|encrypted|credential|private_key)'
       -- Hashes, ids, idempotency/dedup keys and timestamps are not secrets.
       AND c.column_name !~* '(hash|_id$|idempotency|dedup|_at$|prefix|last4|hint)'
  LOOP
    n := n + 1;
    IF (r.t || '.' || r.col) = ANY (allowed) THEN CONTINUE; END IF;
    IF has_column_privilege('anon', format('public.%I', r.t), r.col, 'SELECT')
       OR has_column_privilege('authenticated', format('public.%I', r.t), r.col, 'SELECT') THEN
      failed := failed || (r.t || '.' || r.col);
    END IF;
  END LOOP;

  -- The scan must have found the known credentials, or the pattern broke.
  IF n < 18 THEN
    RAISE EXCEPTION 'verify-client-secret-grants: only % candidate columns matched; the name pattern no longer finds the credentials', n;
  END IF;
  -- Each allowed entry must still exist: a stale one hides nothing but
  -- reads as a decision someone made.
  FOR r IN SELECT unnest(allowed) AS a LOOP
    IF NOT EXISTS (
      SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = split_part(r.a, '.', 1)
         AND column_name = split_part(r.a, '.', 2)) THEN
      failed := failed || ('allowed entry with no column: ' || r.a);
    END IF;
  END LOOP;

  IF cardinality(failed) > 0 THEN
    RAISE EXCEPTION 'verify-client-secret-grants: failed (a client role can read these): %', array_to_string(failed, ', ');
  END IF;
  RAISE NOTICE 'verify-client-secret-grants: % credential columns closed to clients', n - cardinality(allowed);
END $verify$;
