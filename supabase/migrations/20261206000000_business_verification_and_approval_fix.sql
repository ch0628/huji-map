-- Migration: 20261206000000_business_verification_and_approval_fix.sql
-- Purpose:
--   1. Enforce business registration number (document verification) at review submission time
--      while still permitting draft creation/saving without a registration number.
--   2. Support adding/updating business registration number during draft/rejected edits
--      and creating fresh 'pending' verification records on resubmission while preserving
--      all historical 'rejected' / 'approved' verification records.
--   3. Separate VERIFICATION_REQUIRED_FOR_APPROVAL (HM007) from BUSINESS_NOT_PENDING (HM005)
--      and REGISTRATION_NUMBER_REQUIRED (HM008) so admin and merchant errors never collide.

-- ============================================================================
-- 1. SAFE BOOLEAN HELPER: has_business_registration_number
-- ============================================================================
-- Returns whether the business currently has a valid stored registration number
-- (either pending for upcoming review or preserved from a prior submission),
-- WITHOUT ever exposing the private registration_number column to authenticated callers.
create or replace function public.has_business_registration_number(
  p_business_id uuid
)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (
      auth.uid() is not null
      and (
        public.is_admin(auth.uid())
        or public.is_business_member(p_business_id, false)
      )
      and exists (
        select 1
        from public.business_verifications bv
        where bv.business_id = p_business_id
          and bv.registration_number is not null
          and bv.registration_number ~ '^[0-9]{3}-?[0-9]{2}-?[0-9]{5}$'
          and bv.status in ('pending', 'rejected', 'approved')
      )
    ),
    false
  );
$$;

revoke all on function public.has_business_registration_number(uuid) from public, anon, authenticated;
grant execute on function public.has_business_registration_number(uuid) to authenticated, service_role;

-- ============================================================================
-- 2. SAFE UPSERT HELPER FOR DRAFT/REJECTED EDITS: upsert_business_registration_number
-- ============================================================================
-- Allows active business members (or admin) to enter or update registration_number
-- while the business is in 'draft' or 'rejected' status.
-- Preserves all existing 'rejected' / 'approved' verification history rows.
create or replace function public.upsert_business_registration_number(
  p_business_id uuid,
  p_registration_number text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_reg_num text := nullif(btrim(p_registration_number), '');
  v_business public.businesses;
  v_pending_verif_id uuid;
begin
  if v_uid is null then
    raise exception 'UNAUTHENTICATED' using errcode = '28000';
  end if;

  if p_business_id is null or (
    not coalesce(public.is_admin(v_uid), false)
    and not public.is_business_member(p_business_id, false)
  ) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  select * into v_business
  from public.businesses b
  where b.id = p_business_id
  for update;

  if not found then
    raise exception 'BUSINESS_NOT_FOUND' using errcode = 'P0002';
  end if;

  if v_business.registration_status = 'suspended' then
    raise exception 'BUSINESS_SUSPENDED' using errcode = 'HM003';
  elsif v_business.registration_status not in ('draft', 'rejected') then
    raise exception 'REGISTRATION_NUMBER_LOCKED' using errcode = '42501';
  end if;

  if v_reg_num is null then
    return false;
  end if;

  if v_reg_num !~ '^[0-9]{3}-?[0-9]{2}-?[0-9]{5}$' then
    raise exception 'INVALID_REGISTRATION_NUMBER' using errcode = '22023';
  end if;

  select bv.id into v_pending_verif_id
  from public.business_verifications bv
  where bv.business_id = p_business_id
    and bv.status = 'pending'
    and bv.reviewed_by is null
    and bv.reviewed_at is null
  order by bv.created_at desc
  limit 1;

  if v_pending_verif_id is not null then
    update public.business_verifications
    set method = 'document',
        registration_number = v_reg_num,
        submitted_by = v_uid
    where id = v_pending_verif_id;
  else
    insert into public.business_verifications (
      business_id,
      submitted_by,
      method,
      registration_number,
      status
    )
    values (
      p_business_id,
      v_uid,
      'document',
      v_reg_num,
      'pending'
    );
  end if;

  return true;
end;
$$;

revoke all on function public.upsert_business_registration_number(uuid, text) from public, anon, authenticated;
grant execute on function public.upsert_business_registration_number(uuid, text) to authenticated, service_role;

-- ============================================================================
-- 3. ATOMIC REVIEW SUBMISSION RPC: submit_business_for_review(uuid, text)
-- ============================================================================
-- Atomically transitions draft/rejected -> pending AND guarantees a valid 'pending'
-- verification record exists while preserving all historical verification rows.
drop function if exists public.submit_business_for_review(uuid);

create or replace function public.submit_business_for_review(
  p_business_id uuid,
  p_registration_number text default null
)
returns public.businesses
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_business public.businesses;
  v_reg_num text := nullif(btrim(p_registration_number), '');
  v_pending_verif_id uuid;
  v_prev_reg_num text;
begin
  if v_uid is null then
    raise exception 'UNAUTHENTICATED' using errcode = '28000';
  end if;

  if p_business_id is null or not public.is_business_member(p_business_id, true) then
    raise exception 'FORBIDDEN' using errcode = '42501';
  end if;

  select * into v_business
  from public.businesses b
  where b.id = p_business_id
  for update;

  if not found then
    raise exception 'BUSINESS_NOT_FOUND' using errcode = 'P0002';
  end if;

  if v_business.registration_status = 'pending' then
    raise exception 'BUSINESS_ALREADY_PENDING' using errcode = 'HM001';
  elsif v_business.registration_status = 'approved' then
    raise exception 'BUSINESS_ALREADY_APPROVED' using errcode = 'HM002';
  elsif v_business.registration_status = 'suspended' then
    raise exception 'BUSINESS_SUSPENDED' using errcode = 'HM003';
  elsif v_business.registration_status not in ('draft', 'rejected') then
    raise exception 'BUSINESS_INVALID_STATE' using errcode = 'HM005';
  end if;

  -- Required core business fields check
  if coalesce(btrim(v_business.name), '') = ''
     or coalesce(btrim(v_business.category), '') = ''
     or coalesce(btrim(v_business.road_address), '') = ''
     or v_business.latitude is null
     or v_business.longitude is null
     or (v_business.latitude = 0 and v_business.longitude = 0) then
    raise exception 'BUSINESS_INCOMPLETE_REQUIRED_FIELDS' using errcode = 'HM005';
  end if;

  if v_reg_num is not null then
    if v_reg_num !~ '^[0-9]{3}-?[0-9]{2}-?[0-9]{5}$' then
      raise exception 'INVALID_REGISTRATION_NUMBER' using errcode = '22023';
    end if;

    select bv.id into v_pending_verif_id
    from public.business_verifications bv
    where bv.business_id = p_business_id
      and bv.status = 'pending'
      and bv.reviewed_by is null
      and bv.reviewed_at is null
    order by bv.created_at desc
    limit 1;

    if v_pending_verif_id is not null then
      update public.business_verifications
      set method = 'document',
          registration_number = v_reg_num,
          submitted_by = v_uid
      where id = v_pending_verif_id;
    else
      insert into public.business_verifications (
        business_id,
        submitted_by,
        method,
        registration_number,
        status
      )
      values (
        p_business_id,
        v_uid,
        'document',
        v_reg_num,
        'pending'
      );
    end if;
  else
    -- Check if a valid pending verification already exists
    select bv.id into v_pending_verif_id
    from public.business_verifications bv
    where bv.business_id = p_business_id
      and bv.status = 'pending'
      and bv.reviewed_by is null
      and bv.reviewed_at is null
      and (
        bv.method <> 'document'
        or (
          bv.registration_number is not null
          and bv.registration_number ~ '^[0-9]{3}-?[0-9]{2}-?[0-9]{5}$'
        )
      )
    order by bv.created_at desc
    limit 1;

    if v_pending_verif_id is null then
      -- For rejected businesses resubmitted without typing a new registration number,
      -- preserve prior verification history and create a new pending record from the
      -- most recent valid registration number if one exists.
      if v_business.registration_status = 'rejected' then
        select bv.registration_number into v_prev_reg_num
        from public.business_verifications bv
        where bv.business_id = p_business_id
          and bv.registration_number is not null
          and bv.registration_number ~ '^[0-9]{3}-?[0-9]{2}-?[0-9]{5}$'
        order by bv.created_at desc
        limit 1;
      end if;

      if v_prev_reg_num is not null then
        insert into public.business_verifications (
          business_id,
          submitted_by,
          method,
          registration_number,
          status
        )
        values (
          p_business_id,
          v_uid,
          'document',
          v_prev_reg_num,
          'pending'
        );
      else
        raise exception 'REGISTRATION_NUMBER_REQUIRED' using errcode = 'HM008';
      end if;
    end if;
  end if;

  update public.businesses
  set registration_status = 'pending',
      rejection_reason = null
  where id = p_business_id
  returning * into v_business;

  return v_business;
end;
$$;

revoke all on function public.submit_business_for_review(uuid, text) from public, anon, authenticated;
grant execute on function public.submit_business_for_review(uuid, text) to authenticated, service_role;

-- ============================================================================
-- 4. ADMIN APPROVAL / REJECTION RPC: distinct HM007 for missing verification
-- ============================================================================
create or replace function public.decide_business_approval(
  p_business_id uuid,
  p_decision text,
  p_rejection_reason text default null,
  p_review_notes text default null
)
returns public.businesses
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid uuid := auth.uid();
  v_decision text;
  v_rejection_reason text := nullif(btrim(p_rejection_reason), '');
  v_review_notes text := nullif(btrim(p_review_notes), '');
  v_business public.businesses;
  v_owner_id uuid;
begin
  -- 1. Authentication & admin role verification (NULL-safe)
  if v_uid is null then
    raise exception 'UNAUTHENTICATED' using errcode = '28000';
  end if;

  if coalesce(public.is_admin(v_uid), false) is not true then
    raise exception 'FORBIDDEN_ADMIN_ONLY' using errcode = '42501';
  end if;

  -- 2. Validate decision argument (Explicit NULL, empty string, and whitelist check)
  if p_decision is null or btrim(p_decision) = '' then
    raise exception 'INVALID_DECISION' using errcode = 'HM005';
  end if;

  v_decision := lower(btrim(p_decision));
  if v_decision not in ('approved', 'rejected') then
    raise exception 'INVALID_DECISION' using errcode = 'HM005';
  end if;

  if v_decision = 'rejected' and v_rejection_reason is null then
    raise exception 'REJECTION_REASON_REQUIRED' using errcode = 'HM005';
  end if;

  -- 3. Lock business row
  select * into v_business
  from public.businesses
  where id = p_business_id
  for update;

  if not found then
    raise exception 'BUSINESS_NOT_FOUND' using errcode = 'P0002';
  end if;

  -- 4. Status conflict checks (HM005 reserved for non-pending business state)
  if v_business.registration_status = 'approved' then
    raise exception 'BUSINESS_ALREADY_APPROVED' using errcode = 'HM002';
  elsif v_business.registration_status = 'rejected' and v_decision = 'rejected' then
    raise exception 'BUSINESS_ALREADY_REJECTED' using errcode = 'HM006';
  elsif v_business.registration_status = 'suspended' then
    raise exception 'BUSINESS_SUSPENDED' using errcode = 'HM003';
  elsif v_business.registration_status <> 'pending' then
    raise exception 'BUSINESS_NOT_PENDING' using errcode = 'HM005';
  end if;

  v_owner_id := v_business.created_by;

  -- 5. Execute decision
  if v_decision = 'approved' then
    -- Strictly require a valid pending verification record (HM007 distinct from HM005)
    if not exists (
      select 1 from public.business_verifications bv
      where bv.business_id = p_business_id
        and bv.status = 'pending'
        and (
          bv.method <> 'document'
          or (
            bv.registration_number is not null
            and bv.registration_number ~ '^[0-9]{3}-?[0-9]{2}-?[0-9]{5}$'
          )
        )
    ) then
      raise exception 'VERIFICATION_REQUIRED_FOR_APPROVAL' using errcode = 'HM007';
    end if;

    update public.businesses
    set registration_status = 'approved',
        approved_by = v_uid,
        approved_at = now(),
        rejection_reason = null,
        updated_at = now()
    where id = p_business_id
    returning * into v_business;

    -- Synchronize pending verification to approved (preserving older history rows)
    update public.business_verifications
    set status = 'approved',
        reviewed_by = v_uid,
        reviewed_at = now(),
        review_notes = v_review_notes
    where business_id = p_business_id
      and status = 'pending';

    -- Atomically grant merchant role to owner
    insert into public.user_roles (user_id, role, granted_by, created_at)
    values (v_owner_id, 'merchant', v_uid, now())
    on conflict (user_id, role) do nothing;

    -- Record immutable audit log
    insert into public.audit_logs (
      actor_user_id,
      action,
      entity_type,
      entity_id,
      before_data,
      after_data,
      reason
    ) values (
      v_uid,
      'business.approve',
      'businesses',
      p_business_id,
      jsonb_build_object('registration_status', 'pending'),
      jsonb_build_object(
        'registration_status', 'approved',
        'approved_by', v_uid,
        'approved_at', v_business.approved_at,
        'granted_merchant_to', v_owner_id
      ),
      v_review_notes
    );

  else -- rejected
    update public.businesses
    set registration_status = 'rejected',
        approved_by = null,
        approved_at = null,
        rejection_reason = v_rejection_reason,
        updated_at = now()
    where id = p_business_id
    returning * into v_business;

    -- Synchronize pending verifications to rejected if any exist; preserve older history
    update public.business_verifications
    set status = 'rejected',
        reviewed_by = v_uid,
        reviewed_at = now(),
        review_notes = coalesce(v_review_notes, v_rejection_reason)
    where business_id = p_business_id
      and status = 'pending';

    -- Record immutable audit log
    insert into public.audit_logs (
      actor_user_id,
      action,
      entity_type,
      entity_id,
      before_data,
      after_data,
      reason
    ) values (
      v_uid,
      'business.reject',
      'businesses',
      p_business_id,
      jsonb_build_object('registration_status', 'pending'),
      jsonb_build_object(
        'registration_status', 'rejected',
        'rejection_reason', v_rejection_reason
      ),
      v_rejection_reason
    );
  end if;

  return v_business;
end;
$$;

revoke all on function public.decide_business_approval(uuid, text, text, text) from public, anon, authenticated;
grant execute on function public.decide_business_approval(uuid, text, text, text) to authenticated, service_role;
