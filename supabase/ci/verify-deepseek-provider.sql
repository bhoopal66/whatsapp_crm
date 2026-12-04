-- Behavioural regression suite for DeepSeek as a provider (migration
-- 390): ai_configs, ai_usage_log and message_translations take provider
-- 'deepseek' and still refuse an unknown one; the transfer register
-- (224) logs a DeepSeek call under its own destination 'deepseek' and
-- still refuses an unknown destination.
--
-- ONE statement on purpose (the pinned CLI rejects several). Failing
-- assertions are named in the final exception; fixtures (fresh ids,
-- emails prefixed ds390-, so the block can run twice) are undone by a
-- sentinel exception while the collected results survive.

DO $verify$
DECLARE
  u_a    UUID := gen_random_uuid();
  a_acct UUID;
  r      TEXT;
  v_dest TEXT;
  n      INT := 0;
  failed TEXT[] := '{}';
BEGIN
  BEGIN
  -- Run a statement as the caller: the row count, or the error.
  EXECUTE $fn$
    CREATE FUNCTION pg_temp.ds_try(p_sql text)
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
  VALUES (u_a, 'ds390-a-' || u_a || '@example.invalid');
  SELECT id INTO a_acct FROM accounts WHERE owner_user_id = u_a;
  IF a_acct IS NULL THEN
    RAISE EXCEPTION 'fixture: auth.users trigger did not provision an account';
  END IF;

  -- ai_configs.provider
  r := pg_temp.ds_try(format(
         'INSERT INTO public.ai_configs (account_id, provider, model, api_key) VALUES (%L, %L, %L, %L)',
         a_acct, 'deepseek', 'deepseek-flash', 'ds390-not-a-key'));
  n := n + 1;
  IF r <> '1' THEN
    failed := array_append(failed, ('ai_configs refused provider deepseek: ' || r)::text);
  END IF;

  r := pg_temp.ds_try(format(
         'UPDATE public.ai_configs SET provider = %L WHERE account_id = %L',
         'foo', a_acct));
  n := n + 1;
  IF r NOT LIKE 'ERROR 23514%' THEN
    failed := array_append(failed, ('ai_configs accepted provider foo: ' || r)::text);
  END IF;

  -- ai_usage_log.provider
  r := pg_temp.ds_try(format(
         'INSERT INTO public.ai_usage_log (account_id, mode, provider, model) VALUES (%L, %L, %L, %L)',
         a_acct, 'draft', 'deepseek', 'deepseek-flash'));
  n := n + 1;
  IF r <> '1' THEN
    failed := array_append(failed, ('ai_usage_log refused provider deepseek: ' || r)::text);
  END IF;

  r := pg_temp.ds_try(format(
         'INSERT INTO public.ai_usage_log (account_id, mode, provider, model) VALUES (%L, %L, %L, %L)',
         a_acct, 'draft', 'foo', 'm'));
  n := n + 1;
  IF r NOT LIKE 'ERROR 23514%' THEN
    failed := array_append(failed, ('ai_usage_log accepted provider foo: ' || r)::text);
  END IF;

  -- message_translations.provider (a row needs a message; the list is
  -- read from the constraint itself)
  n := n + 1;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'public.message_translations'::regclass
                    AND conname = 'message_translations_provider_check'
                    AND pg_get_constraintdef(oid) LIKE '%deepseek%'
                    AND pg_get_constraintdef(oid) LIKE '%anthropic%'
                    AND pg_get_constraintdef(oid) LIKE '%openai%') THEN
    failed := array_append(failed, 'message_translations_provider_check does not list openai, anthropic and deepseek'::text);
  END IF;

  -- The transfer register: a DeepSeek call is logged as 'deepseek'.
  r := pg_temp.ds_try(format(
         'SELECT public.ai_transfer_check(%L, %L, %L, %L, %s)',
         a_acct, 'deepseek', 'reply', 'deepseek-flash', 10));
  n := n + 1;
  IF r <> '1' THEN
    failed := array_append(failed, ('ai_transfer_check refused destination deepseek: ' || r)::text);
  END IF;

  SELECT l.destination INTO v_dest FROM public.ai_transfer_log l
   WHERE l.account_id = a_acct AND l.model = 'deepseek-flash';
  n := n + 1;
  IF v_dest IS DISTINCT FROM 'deepseek' THEN
    failed := array_append(failed, ('transfer log destination is not deepseek: ' || coalesce(v_dest, 'no row'))::text);
  END IF;

  r := pg_temp.ds_try(format(
         'SELECT public.ai_transfer_check(%L, %L, %L, %L, %s)',
         a_acct, 'foo', 'reply', 'm', 10));
  n := n + 1;
  IF r NOT LIKE 'ERROR 23514%' THEN
    failed := array_append(failed, ('ai_transfer_check accepted destination foo: ' || r)::text);
  END IF;

  RAISE EXCEPTION USING ERRCODE = 'ZT390', MESSAGE = 'verify-deepseek-provider rollback';
  EXCEPTION WHEN SQLSTATE 'ZT390' THEN
    NULL;
  END;

  IF array_length(failed, 1) > 0 THEN
    RAISE EXCEPTION 'deepseek provider verification: % of % checks failed: %',
      array_length(failed, 1), n, array_to_string(failed, ' | ');
  END IF;
  RAISE NOTICE 'deepseek provider verification passed (% checks)', n;
END
$verify$;
