-- ==============================================================================
-- Migration: 20261202000000_kakao_quota_guard.sql
-- Description: 앱 전체 카카오 API 일일/월간 무료 쿼터 집계 및 초과 방지 가드
-- Free Tier Reference:
--   - 주소 검색: 100,000 / day
--   - 키워드 검색: 100,000 / day
--   - 웹 지도 SDK: 300,000 / day
--   - 전체 월간 쿼터: 3,000,000 / month
-- Safety Cutoffs (prevent paid overage):
--   - keyword daily cap: 40,000 / day
--   - address daily cap: 40,000 / day
--   - keyword+address daily combined cap: 65,000 / day
--   - map_sdk daily cap: 200,000 / day
--   - monthly combined cap (keyword + address + map_sdk): 2,400,000 / month
-- Security:
--   - 비식별 일별 집계만 저장 (사용자 ID, IP, 좌표, 검색어 일체 미저장)
--   - anon / authenticated 직접 쓰기·RPC 호출 차단 (service_role 전용)
--   - SELECT는 관리자(admin)만 가능
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.kakao_api_daily_usage (
  stat_date date NOT NULL,
  api_kind text NOT NULL CHECK (api_kind IN ('keyword', 'address', 'map_sdk')),
  used_count bigint NOT NULL DEFAULT 0 CHECK (used_count >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (stat_date, api_kind)
);

COMMENT ON TABLE public.kakao_api_daily_usage IS
  'Non-identifying app-wide daily Kakao API call counter (KST date + api_kind + used_count only) for free-tier quota protection. Stores zero PII, IP, coordinates, or query strings.';

CREATE INDEX IF NOT EXISTS idx_kakao_api_daily_usage_date
  ON public.kakao_api_daily_usage(stat_date DESC);

ALTER TABLE public.kakao_api_daily_usage ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public.kakao_api_daily_usage FROM PUBLIC, anon, authenticated;
GRANT SELECT ON TABLE public.kakao_api_daily_usage TO authenticated, service_role;

DROP POLICY IF EXISTS "kakao_api_daily_usage_admin_select" ON public.kakao_api_daily_usage;
CREATE POLICY "kakao_api_daily_usage_admin_select"
  ON public.kakao_api_daily_usage
  FOR SELECT
  TO authenticated
  USING (public.is_admin(auth.uid()));

CREATE OR REPLACE FUNCTION public.reserve_kakao_api_quota(
  p_keyword_count integer DEFAULT 0,
  p_address_count integer DEFAULT 0,
  p_map_sdk_count integer DEFAULT 0,
  p_mode text DEFAULT 'reserve'
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_kw_req integer := coalesce(p_keyword_count, 0);
  v_addr_req integer := coalesce(p_address_count, 0);
  v_sdk_req integer := coalesce(p_map_sdk_count, 0);
  v_mode text := coalesce(nullif(trim(p_mode), ''), 'reserve');

  v_daily_kw_cap constant bigint := 40000;
  v_daily_addr_cap constant bigint := 40000;
  v_daily_local_cap constant bigint := 65000;
  v_daily_sdk_cap constant bigint := 200000;
  v_monthly_total_cap constant bigint := 2400000;

  v_now_kst timestamp := now() AT TIME ZONE 'Asia/Seoul';
  v_date date := v_now_kst::date;
  v_month_start date := date_trunc('month', v_now_kst)::date;
  v_month_end date := (date_trunc('month', v_now_kst) + interval '1 month')::date;

  v_cur_kw bigint := 0;
  v_cur_addr bigint := 0;
  v_cur_sdk bigint := 0;
  v_cur_month_total bigint := 0;

  v_reason text := null;
  v_allowed boolean := true;
BEGIN
  IF coalesce(auth.role(), '') IN ('anon', 'authenticated') THEN
    RAISE EXCEPTION 'Direct client execution of Kakao quota RPC is prohibited. Use Next.js API endpoints.'
      USING ERRCODE = '42501';
  END IF;

  IF v_mode NOT IN ('reserve', 'status') THEN
    RAISE EXCEPTION 'Invalid mode "%"', v_mode USING ERRCODE = '22023';
  END IF;

  IF v_kw_req < 0 OR v_kw_req > 50 OR v_addr_req < 0 OR v_addr_req > 50 OR v_sdk_req < 0 OR v_sdk_req > 10 THEN
    RAISE EXCEPTION 'Requested quota counts out of valid bounds' USING ERRCODE = '22023';
  END IF;

  -- Serialize daily/monthly cap check + increment atomically across Cloud Run instances
  PERFORM pg_advisory_xact_lock(hashtext('public.kakao_api_daily_usage'));

  SELECT
    coalesce(sum(used_count) FILTER (WHERE stat_date = v_date AND api_kind = 'keyword'), 0),
    coalesce(sum(used_count) FILTER (WHERE stat_date = v_date AND api_kind = 'address'), 0),
    coalesce(sum(used_count) FILTER (WHERE stat_date = v_date AND api_kind = 'map_sdk'), 0),
    coalesce(sum(used_count), 0)
  INTO v_cur_kw, v_cur_addr, v_cur_sdk, v_cur_month_total
  FROM public.kakao_api_daily_usage
  WHERE stat_date >= v_month_start AND stat_date < v_month_end;

  IF v_mode = 'reserve' THEN
    IF v_cur_month_total + v_kw_req + v_addr_req + v_sdk_req > v_monthly_total_cap THEN
      v_allowed := false;
      v_reason := 'MONTHLY_QUOTA_EXCEEDED';
    ELSIF v_kw_req > 0 AND v_cur_kw + v_kw_req > v_daily_kw_cap THEN
      v_allowed := false;
      v_reason := 'DAILY_KEYWORD_QUOTA_EXCEEDED';
    ELSIF v_addr_req > 0 AND v_cur_addr + v_addr_req > v_daily_addr_cap THEN
      v_allowed := false;
      v_reason := 'DAILY_ADDRESS_QUOTA_EXCEEDED';
    ELSIF (v_kw_req + v_addr_req) > 0 AND (v_cur_kw + v_cur_addr + v_kw_req + v_addr_req) > v_daily_local_cap THEN
      v_allowed := false;
      v_reason := 'DAILY_LOCAL_QUOTA_EXCEEDED';
    ELSIF v_sdk_req > 0 AND v_cur_sdk + v_sdk_req > v_daily_sdk_cap THEN
      v_allowed := false;
      v_reason := 'DAILY_MAP_SDK_QUOTA_EXCEEDED';
    END IF;

    IF v_allowed THEN
      IF v_kw_req > 0 THEN
        INSERT INTO public.kakao_api_daily_usage (stat_date, api_kind, used_count, updated_at)
        VALUES (v_date, 'keyword', v_kw_req, now())
        ON CONFLICT (stat_date, api_kind)
        DO UPDATE SET
          used_count = public.kakao_api_daily_usage.used_count + EXCLUDED.used_count,
          updated_at = now();
        v_cur_kw := v_cur_kw + v_kw_req;
        v_cur_month_total := v_cur_month_total + v_kw_req;
      END IF;

      IF v_addr_req > 0 THEN
        INSERT INTO public.kakao_api_daily_usage (stat_date, api_kind, used_count, updated_at)
        VALUES (v_date, 'address', v_addr_req, now())
        ON CONFLICT (stat_date, api_kind)
        DO UPDATE SET
          used_count = public.kakao_api_daily_usage.used_count + EXCLUDED.used_count,
          updated_at = now();
        v_cur_addr := v_cur_addr + v_addr_req;
        v_cur_month_total := v_cur_month_total + v_addr_req;
      END IF;

      IF v_sdk_req > 0 THEN
        INSERT INTO public.kakao_api_daily_usage (stat_date, api_kind, used_count, updated_at)
        VALUES (v_date, 'map_sdk', v_sdk_req, now())
        ON CONFLICT (stat_date, api_kind)
        DO UPDATE SET
          used_count = public.kakao_api_daily_usage.used_count + EXCLUDED.used_count,
          updated_at = now();
        v_cur_sdk := v_cur_sdk + v_sdk_req;
        v_cur_month_total := v_cur_month_total + v_sdk_req;
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'allowed', v_allowed,
    'reason', v_reason,
    'statDate', v_date,
    'dailyKeywordUsed', v_cur_kw,
    'dailyKeywordCap', v_daily_kw_cap,
    'dailyAddressUsed', v_cur_addr,
    'dailyAddressCap', v_daily_addr_cap,
    'dailyLocalCombinedUsed', v_cur_kw + v_cur_addr,
    'dailyLocalCombinedCap', v_daily_local_cap,
    'dailyMapSdkUsed', v_cur_sdk,
    'dailyMapSdkCap', v_daily_sdk_cap,
    'monthlyTotalUsed', v_cur_month_total,
    'monthlyTotalCap', v_monthly_total_cap
  );
END;
$$;

REVOKE ALL ON FUNCTION public.reserve_kakao_api_quota(integer, integer, integer, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reserve_kakao_api_quota(integer, integer, integer, text) TO service_role;
