-- Behavioural regression suite for OpenRouter and Ollama as chat
-- providers (migration 414): ai_configs, ai_usage_log and
-- message_translations take provider 'openrouter' and 'ollama' and
-- still refuse an unknown one; the transfer register (224) logs an
-- Ollama call under its own destination 'ollama' (and an OpenRouter
-- one under 'openrouter', 395) and still refuses an unknown
-- destination; the earlier providers are still listed.
--
-- ONE statement on purpose (the pinned CLI rejects several). Failing
-- assertions are named in the final exception; fixtures (fresh ids,
-- emails prefixed pr414-, so the block can run twice) are undone by a
-- sentinel exception while the collected results survive.

DO $verify$
DECLARE
  u_a    UUID := gen_random_uuid();
  a_acct UUID;
  r      TEXT;
  v_dest TEXT;
  v_prov TEXT;
  v_tbl  TEXT;
  v_con  TEXT;
  n      INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as the caller: the row count, or the error.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.pr_try(p_sql text)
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
  VALUES (u_a, 'pr414-a-' || u_a || '@example.invalid');
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_a;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;

  -- ai_configs.provider: both new providers, and no unknown one.
  r := pg_temp.pr_try(format(
         'INSERT INTO public.ai_configs (account_id, provider, model, api_key) VALUES (%L, %L, %L, %L)',
         a_acct, 'openrouter', 'openai/gpt-oss-120b', 'pr414-not-a-key'));
  n := n + 1;
  IF r <> '1' THEN
    failed := array_append(failed, ('ai_configs refused provider openrouter: ' || r)::text);
  END IF;

  r := pg_temp.pr_try(format(
         'UPDATE public.ai_configs SET provider = %L, model = %L WHERE account_id = %L',
         'ollama', 'gemma4:9b', a_acct));
  n := n + 1;
  IF r <> '1' THEN
    failed := array_append(failed, ('ai_configs refused provider ollama: ' || r)::text);
  END IF;

  r := pg_temp.pr_try(format(
         'UPDATE public.ai_configs SET provider = %L WHERE account_id = %L',
         'foo', a_acct));
  n := n + 1;
  IF r NOT LIKE 'ERROR 23514%' THEN
    failed := array_append(failed, ('ai_configs accepted provider foo: ' || r)::text);
  END IF;

  -- ai_usage_log.provider
  FOREACH v_prov IN ARRAY ARRAY['openrouter', 'ollama'] LOOP
    r := pg_temp.pr_try(format(
           'INSERT INTO public.ai_usage_log (account_id, mode, provider, model) VALUES (%L, %L, %L, %L)',
           a_acct, 'draft', v_prov, 'pr414-model'));
    n := n + 1;
    IF r <> '1' THEN
      failed := array_append(failed, ('ai_usage_log refused provider ' || v_prov || ': ' || r)::text);
    END IF;
  END LOOP;

  r := pg_temp.pr_try(format(
         'INSERT INTO public.ai_usage_log (account_id, mode, provider, model) VALUES (%L, %L, %L, %L)',
         a_acct, 'draft', 'foo', 'm'));
  n := n + 1;
  IF r NOT LIKE 'ERROR 23514%' THEN
    failed := array_append(failed, ('ai_usage_log accepted provider foo: ' || r)::text);
  END IF;

  -- Every provider CHECK lists all five providers (message_translations
  -- needs a message for a row, so its list is read from the constraint).
  FOR v_tbl, v_con IN
    SELECT * FROM (VALUES
      ('ai_configs', 'ai_configs_provider_check'),
      ('ai_usage_log', 'ai_usage_log_provider_check'),
      ('message_translations', 'message_translations_provider_check')) AS c(t, k)
  LOOP
    FOREACH v_prov IN ARRAY ARRAY['openai', 'anthropic', 'deepseek', 'openrouter', 'ollama'] LOOP
      n := n + 1;
      IF NOT EXISTS (SELECT 1 FROM pg_constraint
                      WHERE conrelid = ('public.' || v_tbl)::regclass
                        AND conname = v_con
                        AND pg_get_constraintdef(oid) LIKE '%''' || v_prov || '''%') THEN
        failed := array_append(failed, (v_con || ' does not list ' || v_prov)::text);
      END IF;
    END LOOP;
  END LOOP;

  -- The transfer register: each call is logged under its own destination.
  FOREACH v_prov IN ARRAY ARRAY['openrouter', 'ollama'] LOOP
    r := pg_temp.pr_try(format(
           'SELECT public.ai_transfer_check(%L, %L, %L, %L, %s)',
           a_acct, v_prov, 'reply', 'pr414-' || v_prov, 10));
    n := n + 1;
    IF r <> '1' THEN
      failed := array_append(failed, ('ai_transfer_check refused destination ' || v_prov || ': ' || r)::text);
    END IF;
  END LOOP;

  FOREACH v_prov IN ARRAY ARRAY['openrouter', 'ollama'] LOOP
    SELECT l.destination INTO v_dest FROM public.ai_transfer_log l
     WHERE l.account_id = a_acct AND l.model = 'pr414-' || v_prov;
    n := n + 1;
    IF v_dest IS DISTINCT FROM v_prov THEN
      failed := array_append(failed, ('transfer log destination is not ' || v_prov || ': ' || coalesce(v_dest, 'no row'))::text);
    END IF;
  END LOOP;

  r := pg_temp.pr_try(format(
         'SELECT public.ai_transfer_check(%L, %L, %L, %L, %s)',
         a_acct, 'foo', 'reply', 'm', 10));
  n := n + 1;
  IF r NOT LIKE 'ERROR 23514%' THEN
    failed := array_append(failed, ('ai_transfer_check accepted destination foo: ' || r)::text);
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT414', MESSAGE = 'verify-openrouter-ollama-providers rollback';
  EXCEPTION WHEN SQLSTATE 'ZT414' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'openrouter/ollama provider verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'openrouter/ollama provider verification passed (% checks)', n;
END
$verify$;
