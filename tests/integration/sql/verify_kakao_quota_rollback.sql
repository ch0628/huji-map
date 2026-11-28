-- Verify 20261202000000_kakao_quota_guard.sql inside a rolled-back transaction
DO $$
DECLARE
  v_res jsonb;
  v_kst_date date := (now() AT TIME ZONE 'Asia/Seoul')::date;
  v_month_start date := date_trunc('month', now() AT TIME ZONE 'Asia/Seoul')::date;
BEGIN
  -- 1) Table and RLS checks
  IF NOT EXISTS (
    SELECT 1 FROM pg_tables
    WHERE schemaname = 'public' AND tablename = 'kakao_api_daily_usage' AND rowsecurity = true
  ) THEN
    RAISE EXCEPTION 'kakao_api_daily_usage missing or RLS not enabled';
  END IF;

  -- 2) Verify anon / authenticated cannot execute reserve_kakao_api_quota or write table
  IF has_table_privilege('anon', 'public.kakao_api_daily_usage', 'SELECT')
     OR has_table_privilege('anon', 'public.kakao_api_daily_usage', 'INSERT')
     OR has_table_privilege('authenticated', 'public.kakao_api_daily_usage', 'INSERT')
     OR has_table_privilege('authenticated', 'public.kakao_api_daily_usage', 'UPDATE') THEN
    RAISE EXCEPTION 'Excessive privileges on kakao_api_daily_usage';
  END IF;

  IF has_function_privilege('anon', 'public.reserve_kakao_api_quota(integer, integer, integer, text)', 'EXECUTE')
     OR has_function_privilege('authenticated', 'public.reserve_kakao_api_quota(integer, integer, integer, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'anon/authenticated must not execute reserve_kakao_api_quota';
  END IF;

  -- 3) Direct anon/authenticated RPC call inside function must raise 42501
  PERFORM set_config('request.jwt.claim.role', 'anon', true);
  BEGIN
    PERFORM public.reserve_kakao_api_quota(1, 0, 0, 'reserve');
    RAISE EXCEPTION 'Expected 42501 for anon role';
  EXCEPTION WHEN SQLSTATE '42501' THEN
    -- ok
  END;

  -- 4) service_role normal reservation & atomic accumulation
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  v_res := public.reserve_kakao_api_quota(2, 3, 1, 'reserve');
  IF NOT ((v_res->>'allowed')::boolean) THEN
    RAISE EXCEPTION 'Expected initial reservation to succeed: %', v_res;
  END IF;
  IF (v_res->>'dailyKeywordUsed')::bigint <> 2
     OR (v_res->>'dailyAddressUsed')::bigint <> 3
     OR (v_res->>'dailyMapSdkUsed')::bigint <> 1
     OR (v_res->>'monthlyTotalUsed')::bigint <> 6 THEN
    RAISE EXCEPTION 'Unexpected counters after reserve: %', v_res;
  END IF;

  -- 5) Daily keyword cap enforcement (40,000) without increment
  INSERT INTO public.kakao_api_daily_usage (stat_date, api_kind, used_count)
  VALUES (v_kst_date, 'keyword', 40000)
  ON CONFLICT (stat_date, api_kind) DO UPDATE SET used_count = 40000;

  v_res := public.reserve_kakao_api_quota(1, 0, 0, 'reserve');
  IF (v_res->>'allowed')::boolean OR (v_res->>'reason') <> 'DAILY_KEYWORD_QUOTA_EXCEEDED' THEN
    RAISE EXCEPTION 'Expected DAILY_KEYWORD_QUOTA_EXCEEDED, got: %', v_res;
  END IF;
  IF (v_res->>'dailyKeywordUsed')::bigint <> 40000 THEN
    RAISE EXCEPTION 'Keyword usage should not increment when rejected';
  END IF;

  -- 6) Monthly combined cap enforcement (2,400,000) across earlier days in same month
  INSERT INTO public.kakao_api_daily_usage (stat_date, api_kind, used_count)
  VALUES (v_month_start, 'map_sdk', 2360000)
  ON CONFLICT (stat_date, api_kind) DO UPDATE SET used_count = EXCLUDED.used_count + 2360000;

  v_res := public.reserve_kakao_api_quota(0, 5, 0, 'reserve');
  IF (v_res->>'allowed')::boolean OR (v_res->>'reason') <> 'MONTHLY_QUOTA_EXCEEDED' THEN
    RAISE EXCEPTION 'Expected MONTHLY_QUOTA_EXCEEDED, got: %', v_res;
  END IF;

  -- Rollback all test data cleanly
  RAISE EXCEPTION 'ROLLBACK_VERIFY_OK' USING ERRCODE = 'P0099';
EXCEPTION WHEN SQLSTATE 'P0099' THEN
  NULL;
END;
$$;
