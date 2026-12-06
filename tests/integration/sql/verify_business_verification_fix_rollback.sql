-- ==============================================================================
-- Business Verification & Approval Fix Rollback Verification SQL
-- Verifies: supabase/migrations/20261206000000_business_verification_and_approval_fix.sql
--   1. has_business_registration_number(uuid)
--   2. upsert_business_registration_number(uuid, text)
--   3. submit_business_for_review(uuid, text) atomic verification creation & history preservation
--   4. decide_business_approval distinct SQLSTATE HM007 (VERIFICATION_REQUIRED_FOR_APPROVAL) vs HM005 (BUSINESS_NOT_PENDING)
-- Zero residual data guaranteed via subtransaction P0099 forced rollback.
-- ==============================================================================

DO $$
DECLARE
  v_owner_id uuid := 'f7000000-0000-4000-8000-000000000001';
  v_other_id uuid := 'f7000000-0000-4000-8000-000000000002';
  v_admin_id uuid := 'f7000000-0000-4000-8000-000000000003';
  v_biz_draft public.businesses;
  v_biz_legacy public.businesses;
  v_legacy_biz_id uuid := 'f7000000-0000-4000-8000-000000000020';

  v_cnt integer;
  v_has_reg boolean;
  v_verif_status text;
  v_verif_reg_num text;
BEGIN
  -- [G00] Precheck zero collisions with existing synthetic IDs
  SELECT count(*) INTO v_cnt FROM auth.users
  WHERE id IN (v_owner_id, v_other_id, v_admin_id);
  IF v_cnt > 0 THEN
    RAISE EXCEPTION 'PRECHECK_ABORT: synthetic test users already exist';
  END IF;

  SELECT count(*) INTO v_cnt FROM public.businesses
  WHERE id = v_legacy_biz_id;
  IF v_cnt > 0 THEN
    RAISE EXCEPTION 'PRECHECK_ABORT: synthetic business already exists';
  END IF;

  -- [G01] Function signature, SECURITY DEFINER & EXECUTE grant verification
  IF EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'submit_business_for_review'
      AND p.pronargs = 1
  ) THEN
    RAISE EXCEPTION 'FAIL [G01]: old 1-arg submit_business_for_review(uuid) overload still exists';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'public'
      AND p.proname = 'submit_business_for_review'
      AND p.pronargs = 2
      AND p.prosecdef = true
  ) THEN
    RAISE EXCEPTION 'FAIL [G01]: 2-arg submit_business_for_review(uuid, text) SECURITY DEFINER missing';
  END IF;

  IF has_function_privilege('anon', 'public.has_business_registration_number(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.has_business_registration_number(uuid)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.has_business_registration_number(uuid)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [G01]: has_business_registration_number execute grants mismatch';
  END IF;

  IF has_function_privilege('anon', 'public.upsert_business_registration_number(uuid, text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.upsert_business_registration_number(uuid, text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.upsert_business_registration_number(uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [G01]: upsert_business_registration_number execute grants mismatch';
  END IF;

  IF has_function_privilege('anon', 'public.submit_business_for_review(uuid, text)', 'EXECUTE')
     OR NOT has_function_privilege('authenticated', 'public.submit_business_for_review(uuid, text)', 'EXECUTE')
     OR NOT has_function_privilege('service_role', 'public.submit_business_for_review(uuid, text)', 'EXECUTE') THEN
    RAISE EXCEPTION 'FAIL [G01]: submit_business_for_review execute grants mismatch';
  END IF;

  -- Run transactional verification inside subtransaction rolled back at end via P0099
  BEGIN
    -- [G02] Fixture setup
    INSERT INTO auth.users (id, email, raw_user_meta_data)
    VALUES
      (v_owner_id, 'biz_fix_owner@test.local', '{"display_name":"테스트점주"}'::jsonb),
      (v_other_id, 'biz_fix_other@test.local', '{"display_name":"타인"}'::jsonb),
      (v_admin_id, 'biz_fix_admin@test.local', '{"display_name":"테스트관리자"}'::jsonb);

    INSERT INTO public.user_roles (user_id, role)
    VALUES (v_admin_id, 'admin')
    ON CONFLICT DO NOTHING;

    -- [G03] Owner creates a draft business WITHOUT registration number (temp save allowed)
    PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);

    v_biz_draft := public.create_business_with_owner(
      p_name => 'DEMO_테스트카페_임시저장',
      p_category => '카페',
      p_description => NULL,
      p_road_address => '경기도 수원시 팔달구 매산로 1',
      p_jibun_address => NULL,
      p_address_detail => NULL,
      p_latitude => 37.2661,
      p_longitude => 127.0011,
      p_phone => NULL,
      p_website_url => NULL,
      p_registration_number => NULL
    );

    IF v_biz_draft.registration_status <> 'draft' THEN
      RAISE EXCEPTION 'FAIL [G03a]: expected draft status, got %', v_biz_draft.registration_status;
    END IF;

    SELECT public.has_business_registration_number(v_biz_draft.id) INTO v_has_reg;
    IF v_has_reg THEN
      RAISE EXCEPTION 'FAIL [G03b]: expected has_business_registration_number = false without BRN';
    END IF;

    -- Submitting draft without registration number MUST fail with HM008
    BEGIN
      PERFORM public.submit_business_for_review(v_biz_draft.id);
      RAISE EXCEPTION 'FAIL [G03c]: expected HM008 when submitting without BRN';
    EXCEPTION WHEN SQLSTATE 'HM008' THEN
      NULL;
    END;

    -- [G04] Draft edit BRN validation, permission, save & atomic submission
    -- Non-owner rejected with 42501
    PERFORM set_config('request.jwt.claim.sub', v_other_id::text, true);
    BEGIN
      PERFORM public.upsert_business_registration_number(v_biz_draft.id, '000-00-00001');
      RAISE EXCEPTION 'FAIL [G04a]: expected 42501 for non-member';
    EXCEPTION WHEN SQLSTATE '42501' THEN
      NULL;
    END;

    -- Invalid BRN rejected with 22023
    PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
    BEGIN
      PERFORM public.upsert_business_registration_number(v_biz_draft.id, '12345');
      RAISE EXCEPTION 'FAIL [G04b]: expected 22023 for invalid BRN format';
    EXCEPTION WHEN SQLSTATE '22023' THEN
      NULL;
    END;

    -- Valid BRN saved in draft mode creates/updates pending verification record
    IF NOT public.upsert_business_registration_number(v_biz_draft.id, '000-00-00001') THEN
      RAISE EXCEPTION 'FAIL [G04c]: upsert_business_registration_number returned false';
    END IF;

    IF NOT public.has_business_registration_number(v_biz_draft.id) THEN
      RAISE EXCEPTION 'FAIL [G04d]: expected has_business_registration_number = true after save';
    END IF;

    -- Submit succeeds without re-passing BRN because valid pending verification exists
    v_biz_draft := public.submit_business_for_review(v_biz_draft.id);
    IF v_biz_draft.registration_status <> 'pending' THEN
      RAISE EXCEPTION 'FAIL [G04e]: expected pending after submit, got %', v_biz_draft.registration_status;
    END IF;

    -- Modifying BRN while pending is blocked with 42501
    BEGIN
      PERFORM public.upsert_business_registration_number(v_biz_draft.id, '000-00-00002');
      RAISE EXCEPTION 'FAIL [G04f]: expected 42501 when editing BRN in pending status';
    EXCEPTION WHEN SQLSTATE '42501' THEN
      NULL;
    END;

    -- [G05] Error separation: HM005 vs HM007 + legacy pending rejection
    INSERT INTO public.businesses (
      id, name, category, road_address, latitude, longitude, registration_status, created_by
    ) VALUES (
      v_legacy_biz_id, 'DEMO_테스트레거시_무인증대기', '카페', '경기도 수원시 팔달구 매산로 2', 37.2662, 127.0012, 'pending', v_owner_id
    );
    INSERT INTO public.business_members (business_id, user_id, role, membership_status)
    VALUES (v_legacy_biz_id, v_owner_id, 'owner', 'active');

    -- Admin checks HM005 on draft/approved/etc vs HM007 on pending without verification
    PERFORM set_config('request.jwt.claim.sub', v_admin_id::text, true);

    -- Approve legacy pending store with 0 verification rows -> MUST raise HM007 (NOT HM005!)
    BEGIN
      PERFORM public.decide_business_approval(v_legacy_biz_id, 'approved', NULL, NULL);
      RAISE EXCEPTION 'FAIL [G05a]: expected HM007 when approving without verification';
    EXCEPTION WHEN SQLSTATE 'HM007' THEN
      NULL;
    END;

    -- Reject legacy pending store succeeds cleanly
    v_biz_legacy := public.decide_business_approval(
      v_legacy_biz_id,
      'rejected',
      '사업자등록번호 미제출로 보완 필요',
      NULL
    );
    IF v_biz_legacy.registration_status <> 'rejected' THEN
      RAISE EXCEPTION 'FAIL [G05b]: expected rejected, got %', v_biz_legacy.registration_status;
    END IF;

    -- Attempting decision on already-rejected business -> reject raises HM006, approve raises HM005
    BEGIN
      PERFORM public.decide_business_approval(v_legacy_biz_id, 'approved', NULL, NULL);
      RAISE EXCEPTION 'FAIL [G05c]: expected HM005 on non-pending business';
    EXCEPTION WHEN SQLSTATE 'HM005' THEN
      NULL;
    END;

    -- [G06] Reject -> Resubmit preserves verification history and enables approval
    -- First reject v_biz_draft (which had '000-00-00001' pending)
    v_biz_draft := public.decide_business_approval(
      v_biz_draft.id,
      'rejected',
      '테스트 반려 후 재심사 검증',
      '1차 반려'
    );
    IF v_biz_draft.registration_status <> 'rejected' THEN
      RAISE EXCEPTION 'FAIL [G06a]: expected rejected status';
    END IF;

    SELECT status INTO v_verif_status
    FROM public.business_verifications
    WHERE business_id = v_biz_draft.id;
    IF v_verif_status <> 'rejected' THEN
      RAISE EXCEPTION 'FAIL [G06b]: expected prior verification status = rejected, got %', v_verif_status;
    END IF;

    -- Owner resubmits with updated BRN -> MUST create NEW pending row and preserve old rejected row
    PERFORM set_config('request.jwt.claim.sub', v_owner_id::text, true);
    v_biz_draft := public.submit_business_for_review(v_biz_draft.id, '000-00-00009');
    IF v_biz_draft.registration_status <> 'pending' OR v_biz_draft.rejection_reason IS NOT NULL THEN
      RAISE EXCEPTION 'FAIL [G06c]: expected pending and cleared rejection_reason';
    END IF;

    SELECT count(*) INTO v_cnt
    FROM public.business_verifications
    WHERE business_id = v_biz_draft.id;
    IF v_cnt <> 2 THEN
      RAISE EXCEPTION 'FAIL [G06d]: expected 2 verification rows (history preserved), got %', v_cnt;
    END IF;

    SELECT registration_number INTO v_verif_reg_num
    FROM public.business_verifications
    WHERE business_id = v_biz_draft.id AND status = 'pending';
    IF v_verif_reg_num <> '000-00-00009' THEN
      RAISE EXCEPTION 'FAIL [G06e]: expected new pending BRN 000-00-00009, got %', v_verif_reg_num;
    END IF;

    -- Admin approves v_biz_draft -> approved + verification approved + merchant role + audit_log
    PERFORM set_config('request.jwt.claim.sub', v_admin_id::text, true);
    v_biz_draft := public.decide_business_approval(
      v_biz_draft.id,
      'approved',
      NULL,
      '재심사 승인 확인'
    );
    IF v_biz_draft.registration_status <> 'approved' THEN
      RAISE EXCEPTION 'FAIL [G06f]: expected approved status';
    END IF;

    SELECT count(*) INTO v_cnt
    FROM public.business_verifications
    WHERE business_id = v_biz_draft.id AND status = 'rejected';
    IF v_cnt <> 1 THEN
      RAISE EXCEPTION 'FAIL [G06g]: expected historical rejected verification preserved';
    END IF;

    SELECT count(*) INTO v_cnt
    FROM public.business_verifications
    WHERE business_id = v_biz_draft.id AND status = 'approved';
    IF v_cnt <> 1 THEN
      RAISE EXCEPTION 'FAIL [G06h]: expected new verification transitioned to approved';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.user_roles WHERE user_id = v_owner_id AND role = 'merchant'
    ) THEN
      RAISE EXCEPTION 'FAIL [G06i]: expected merchant role granted on approval';
    END IF;

    IF NOT EXISTS (
      SELECT 1 FROM public.audit_logs
      WHERE entity_type = 'businesses' AND entity_id = v_biz_draft.id AND action = 'business.approve'
    ) THEN
      RAISE EXCEPTION 'FAIL [G06j]: expected business.approve audit log';
    END IF;

    PERFORM set_config('request.jwt.claim.sub', '', true);
    PERFORM set_config('request.jwt.claim.role', '', true);

    RAISE EXCEPTION 'BIZ_VERIF_ROLLBACK_OK' USING ERRCODE = 'P0099';
  EXCEPTION
    WHEN SQLSTATE 'P0099' THEN
      NULL;
  END;

  -- [G07] Zero residue verification
  SELECT count(*) INTO v_cnt FROM auth.users
  WHERE id IN (v_owner_id, v_other_id, v_admin_id);
  IF v_cnt > 0 THEN
    RAISE EXCEPTION 'POSTCHECK_FAIL: synthetic test users remain after rollback (% rows)', v_cnt;
  END IF;

  SELECT count(*) INTO v_cnt FROM public.businesses
  WHERE id = v_legacy_biz_id;
  IF v_cnt > 0 THEN
    RAISE EXCEPTION 'POSTCHECK_FAIL: synthetic business remains after rollback (% rows)', v_cnt;
  END IF;

  RAISE NOTICE 'BUSINESS VERIFICATION & APPROVAL FIX ROLLBACK VERIFICATION PASSED WITH 0 RESIDUE!';
END $$;
