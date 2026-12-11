-- Behavioural regression suite for OpenRouter embeddings keys (migration
-- 395): ai_configs.embeddings_provider defaults to 'openai', takes
-- 'openrouter' and refuses anything else; a signed-in session may read
-- it (329's column grants) but still not the key columns; the transfer
-- register (224) logs an OpenRouter call under its own destination and
-- still refuses an unknown one; the chat provider list still refuses an
-- unknown provider (418 made 'openrouter' a chat provider too).
--
-- ONE statement on purpose (the pinned CLI rejects several). Failing
-- assertions are named in the final exception; fixtures (fresh ids,
-- emails prefixed or395-, so the block can run twice) are undone by a
-- sentinel exception while the collected results survive.

DO $verify$
DECLARE
  u_a    UUID := gen_random_uuid();
  a_acct UUID;
  r      TEXT;
  v_text TEXT;
  n      INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.or_try(p_sql text)
    RETURNS text LANGUAGE plpgsql AS $body$
    DECLARE c bigint;
    BEGIN
      EXECUTE p_sql;
      GET DIAGNOSTICS c = ROW_COUNT;
      RETURN c::text;
    EXCEPTION WHEN OTHERS THEN
      RETURN 'ERROR ' || SQLSTATE || ': ' || SQLERRM;
    END $body$
  $fn$;

  INSERT INTO auth.users (id, email)
  VALUES (u_a, 'or395-a-' || u_a || '@example.invalid');
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_a;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;

  -- A row written without the column reads 'openai'.
  INSERT INTO public.ai_configs (account_id, provider, model, api_key)
  VALUES (a_acct, 'deepseek', 'deepseek-flash', 'or395-not-a-key');
  SELECT c.embeddings_provider INTO v_text FROM public.ai_configs c
   WHERE c.account_id = a_acct;
  n := n + 1;
  IF v_text IS DISTINCT FROM 'openai' THEN
    failed := array_append(failed, ('embeddings_provider default is not openai: ' || coalesce(v_text, 'null'))::text);
  END IF;

  r := pg_temp.or_try(format(
         'UPDATE public.ai_configs SET embeddings_provider = %L, embeddings_api_key = %L WHERE account_id = %L',
         'openrouter', 'or395-not-a-key', a_acct));
  n := n + 1;
  IF r <> '1' THEN
    failed := array_append(failed, ('ai_configs refused embeddings_provider openrouter: ' || r)::text);
  END IF;

  r := pg_temp.or_try(format(
         'UPDATE public.ai_configs SET embeddings_provider = %L WHERE account_id = %L',
         'deepseek', a_acct));
  n := n + 1;
  IF r NOT LIKE 'ERROR 23514%' THEN
    failed := array_append(failed, ('ai_configs accepted embeddings_provider deepseek: ' || r)::text);
  END IF;

  r := pg_temp.or_try(format(
         'UPDATE public.ai_configs SET embeddings_provider = NULL WHERE account_id = %L',
         a_acct));
  n := n + 1;
  IF r NOT LIKE 'ERROR 23502%' THEN
    failed := array_append(failed, ('ai_configs accepted a NULL embeddings_provider: ' || r)::text);
  END IF;

  -- The chat provider list still refuses an unknown provider. (395 left
  -- OpenRouter out of it; 418 added it, verify-openrouter-ollama-providers.sql.)
  r := pg_temp.or_try(format(
         'UPDATE public.ai_configs SET provider = %L WHERE account_id = %L',
         'foo', a_acct));
  n := n + 1;
  IF r NOT LIKE 'ERROR 23514%' THEN
    failed := array_append(failed, ('ai_configs accepted chat provider foo: ' || r)::text);
  END IF;

  -- 329: the column is readable by a signed-in session, the keys are not.
  n := n + 1;
  IF NOT has_column_privilege('authenticated', 'public.ai_configs', 'embeddings_provider', 'SELECT') THEN
    failed := array_append(failed, 'authenticated cannot SELECT ai_configs.embeddings_provider'::text);
  END IF;
  n := n + 1;
  IF has_column_privilege('authenticated', 'public.ai_configs', 'embeddings_api_key', 'SELECT') THEN
    failed := array_append(failed, 'authenticated can SELECT ai_configs.embeddings_api_key'::text);
  END IF;

  -- The transfer register: an OpenRouter call is logged as 'openrouter'.
  r := pg_temp.or_try(format(
         'SELECT public.ai_transfer_check(%L, %L, %L, %L, %s)',
         a_acct, 'openrouter', 'embedding', 'or395-model', 10));
  n := n + 1;
  IF r <> '1' THEN
    failed := array_append(failed, ('ai_transfer_check refused destination openrouter: ' || r)::text);
  END IF;

  SELECT l.destination INTO v_text FROM public.ai_transfer_log l
   WHERE l.account_id = a_acct AND l.model = 'or395-model';
  n := n + 1;
  IF v_text IS DISTINCT FROM 'openrouter' THEN
    failed := array_append(failed, ('transfer log destination is not openrouter: ' || coalesce(v_text, 'no row'))::text);
  END IF;

  -- 390's destinations survive the restatement.
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.ai_transfer_log'::regclass
                    AND conname = 'ai_transfer_log_destination_check'
                    AND pg_get_constraintdef(oid) LIKE '%deepseek%'
                    AND pg_get_constraintdef(oid) LIKE '%typesafe%'
                    AND pg_get_constraintdef(oid) LIKE '%anthropic%') THEN
    failed := array_append(failed, 'ai_transfer_log_destination_check lost a destination'::text);
  END IF;

  r := pg_temp.or_try(format(
         'SELECT public.ai_transfer_check(%L, %L, %L, %L, %s)',
         a_acct, 'foo', 'embedding', 'm', 10));
  n := n + 1;
  IF r NOT LIKE 'ERROR 23514%' THEN
    failed := array_append(failed, ('ai_transfer_check accepted destination foo: ' || r)::text);
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT395', MESSAGE = 'verify-openrouter-embeddings rollback';
  EXCEPTION WHEN SQLSTATE 'ZT395' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'openrouter embeddings verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'openrouter embeddings verification passed (% checks)', n;
END
$verify$;
