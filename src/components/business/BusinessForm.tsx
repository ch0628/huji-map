"use client";

import React, { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import type {
  Business,
  BusinessDetail,
  BusinessRegistrationStatus,
} from "@/lib/businesses/types";
import {
  REGISTRATION_NUMBER_REGEX,
  createBusinessSchema,
  updateBusinessSchema,
} from "@/lib/businesses/validation";
import type { AddressSearchFn, AddressSearchResult } from "@/lib/maps/address-search";
import AddressSearchField from "@/components/map/AddressSearchField";
import { focusFirstErrorField } from "@/lib/forms/validation-ux";

const BUSINESS_CATEGORY_PRESETS = [
  "카페",
  "음식점",
  "편의점",
  "서점/문구",
  "헬스/뷰티",
] as const;

function isPresetBusinessCategory(value: string): boolean {
  return (BUSINESS_CATEGORY_PRESETS as readonly string[]).includes(value);
}

interface BusinessFormProps {
  initialData?: BusinessDetail | Business | null;
  mode?: "create" | "edit";
  onSuccess?: (business: Business) => void;
  addressSearchFn?: AddressSearchFn;
}

export default function BusinessForm({
  initialData,
  mode = "create",
  onSuccess,
  addressSearchFn,
}: BusinessFormProps) {
  const router = useRouter();
  const isEdit = mode === "edit" && Boolean(initialData);

  const status: BusinessRegistrationStatus =
    initialData?.registration_status ?? "draft";
  const isApproved = status === "approved";
  const isPending = status === "pending";
  const isSuspended = status === "suspended";
  const isReadOnly = isPending || isSuspended;

  // Form states
  const initialCategoryValue = initialData?.category?.trim() ?? "카페";
  const initialIsPreset = initialData
    ? isPresetBusinessCategory(initialCategoryValue)
    : true;
  const [name, setName] = useState(initialData?.name ?? "");
  const [categoryPreset, setCategoryPreset] = useState<string>(
    initialIsPreset ? initialCategoryValue : "기타"
  );
  const [customCategory, setCustomCategory] = useState<string>(
    initialIsPreset ? "" : initialCategoryValue === "기타" ? "" : initialCategoryValue
  );
  const category =
    categoryPreset === "기타" ? customCategory : categoryPreset;
  const isCustomCategoryActive = categoryPreset === "기타";
  const [description, setDescription] = useState(
    initialData?.description ?? ""
  );
  const [roadAddress, setRoadAddress] = useState(
    initialData?.road_address ?? ""
  );
  const [jibunAddress, setJibunAddress] = useState(
    initialData?.jibun_address ?? ""
  );
  const [addressDetail, setAddressDetail] = useState(
    initialData?.address_detail ?? ""
  );
  const [latitude, setLatitude] = useState<number | null>(
    initialData?.latitude != null && Number.isFinite(initialData.latitude)
      ? initialData.latitude
      : null
  );
  const [longitude, setLongitude] = useState<number | null>(
    initialData?.longitude != null && Number.isFinite(initialData.longitude)
      ? initialData.longitude
      : null
  );
  const [phone, setPhone] = useState(initialData?.phone ?? "");
  const [websiteUrl, setWebsiteUrl] = useState(
    initialData?.website_url ?? ""
  );
  const [registrationNumber, setRegistrationNumber] = useState("");
  const derivedHasRegistrationNumber = Boolean(
    initialData && "has_registration_number" in initialData
      ? initialData.has_registration_number
      : initialData &&
          "verifications" in initialData &&
          Array.isArray(initialData.verifications) &&
          initialData.verifications.some((v) => v.method === "document")
  );
  const [hasSavedRegistrationNumber, setHasSavedRegistrationNumber] = useState(
    derivedHasRegistrationNumber
  );

  useEffect(() => {
    if (derivedHasRegistrationNumber) {
      setHasSavedRegistrationNumber(true);
    }
  }, [derivedHasRegistrationNumber]);

  // UI status
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isSubmittingReview, setIsSubmittingReview] = useState(false);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [successBanner, setSuccessBanner] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const hasValidCoordinates =
    latitude !== null &&
    longitude !== null &&
    Number.isFinite(latitude) &&
    Number.isFinite(longitude) &&
    !(latitude === 0 && longitude === 0);

  const handleSelectAddress = (result: AddressSearchResult) => {
    setRoadAddress(result.roadAddress);
    setJibunAddress(result.jibunAddress ?? "");
    setLatitude(result.lat);
    setLongitude(result.lng);
    setFieldErrors((prev) => {
      const next = { ...prev };
      delete next.road_address;
      delete next.latitude;
      delete next.longitude;
      delete next.coordinates;
      return next;
    });
  };

  const clearFieldError = (key: string) => {
    setFieldErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const validateForm = (intent: "save" | "submit" = "save") => {
    setFieldErrors({});
    setErrorBanner(null);

    const errors: Record<string, string> = {};
    if (!isApproved || mode === "create") {
      if (!name.trim()) {
        errors.name = "반드시 채워야 하는 값입니다.";
      }
      if (!category.trim()) {
        errors.category = "반드시 채워야 하는 값입니다.";
      }
      if (!roadAddress.trim()) {
        errors.road_address = "반드시 채워야 하는 값입니다.";
        errors.coordinates = "반드시 채워야 하는 값입니다.";
      } else if (!hasValidCoordinates) {
        errors.road_address = "주소 검색을 통해 위치를 선택해 주세요.";
        errors.coordinates = "주소 검색을 통해 위치를 선택해 주세요.";
      }
    }

    const trimmedRegNum = registrationNumber.trim();
    if (trimmedRegNum && !REGISTRATION_NUMBER_REGEX.test(trimmedRegNum)) {
      errors.registration_number =
        "사업자등록번호는 000-00-00000 형식(숫자 10자리)이어야 합니다.";
    } else if (
      intent === "submit" &&
      !trimmedRegNum &&
      !hasSavedRegistrationNumber
    ) {
      errors.registration_number = "반드시 채워야 하는 값입니다.";
    }

    if (mode === "create") {
      const parsed = createBusinessSchema.safeParse({
        name,
        category,
        description: description || null,
        road_address: roadAddress,
        jibun_address: jibunAddress || null,
        address_detail: addressDetail || null,
        latitude: hasValidCoordinates ? latitude! : -999,
        longitude: hasValidCoordinates ? longitude! : -999,
        phone: phone || null,
        website_url: websiteUrl || null,
        registration_number: trimmedRegNum || null,
      });

      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const path = issue.path[0]?.toString() ?? "general";
          if ((path === "latitude" || path === "longitude" || path === "road_address") && !hasValidCoordinates) {
            continue;
          }
          if (!errors[path]) {
            if (path === "website_url") {
              errors[path] = "웹사이트 URL은 http:// 또는 https://로 시작해야 합니다.";
            } else if (path === "registration_number") {
              errors[path] =
                "사업자등록번호는 000-00-00000 형식(숫자 10자리)이어야 합니다.";
            } else if (path === "name" && !name.trim()) {
              errors[path] = "반드시 채워야 하는 값입니다.";
            } else if (path === "category" && !category.trim()) {
              errors[path] = "반드시 채워야 하는 값입니다.";
            } else {
              errors[path] = issue.message;
            }
          }
        }
      }
    } else {
      const parsed = updateBusinessSchema.safeParse({
        ...(isApproved
          ? {}
          : {
              name,
              category,
              road_address: roadAddress,
              jibun_address: jibunAddress || null,
              address_detail: addressDetail || null,
              latitude: hasValidCoordinates ? latitude! : -999,
              longitude: hasValidCoordinates ? longitude! : -999,
            }),
        description: description || null,
        phone: phone || null,
        website_url: websiteUrl || null,
        registration_number: trimmedRegNum || null,
      });

      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          const path = issue.path[0]?.toString() ?? "general";
          if ((path === "latitude" || path === "longitude" || path === "road_address") && (!hasValidCoordinates || isApproved)) {
            continue;
          }
          if (!errors[path]) {
            if (path === "website_url") {
              errors[path] = "웹사이트 URL은 http:// 또는 https://로 시작해야 합니다.";
            } else if (path === "registration_number") {
              errors[path] =
                "사업자등록번호는 000-00-00000 형식(숫자 10자리)이어야 합니다.";
            } else if (path === "name" && !name.trim()) {
              errors[path] = "반드시 채워야 하는 값입니다.";
            } else if (path === "category" && !category.trim()) {
              errors[path] = "반드시 채워야 하는 값입니다.";
            } else {
              errors[path] = issue.message;
            }
          }
        }
      }
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      setErrorBanner("필수 입력 항목 또는 입력 형식을 확인해 주세요.");
      focusFirstErrorField(
        ["name", "category", "road_address", "coordinates", "website_url", "registration_number"],
        errors,
        {
          name: "biz-name",
          category: isCustomCategoryActive ? "biz-category" : "biz-category-select",
          road_address: "biz-road-address-search",
          coordinates: "biz-road-address-search",
          website_url: "biz-website",
          registration_number: "biz-reg-number",
        }
      );
      return false;
    }

    return true;
  };

  // 1. 임시저장 / 정보 수정 (Save Draft / Update)
  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReadOnly) return;
    if (!validateForm()) return;

    setIsSubmitting(true);
    setErrorBanner(null);
    setSuccessBanner(null);

    try {
      const idempotencyKey = crypto.randomUUID();

      if (mode === "create") {
        if (!hasValidCoordinates) {
          throw new Error("주소 검색을 통해 위치를 선택해 주세요.");
        }
        const res = await fetch("/api/v1/merchant/businesses", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-idempotency-key": idempotencyKey,
          },
          body: JSON.stringify({
            name: name.trim(),
            category: category.trim(),
            description: description.trim() || null,
            road_address: roadAddress.trim(),
            jibun_address: jibunAddress.trim() || null,
            address_detail: addressDetail.trim() || null,
            latitude: latitude!,
            longitude: longitude!,
            phone: phone.trim() || null,
            website_url: websiteUrl.trim() || null,
            registration_number: registrationNumber.trim() || null,
          }),
        });

        const data = await res.json();
        if (!res.ok || !data.ok) {
          if (res.status === 401) {
            router.push("/login?returnTo=/merchant/businesses/new&reason=login_required");
            return;
          }
          throw new Error(data.error?.message || "가게 등록에 실패했습니다.");
        }

        setSuccessBanner("가게 등록 신청서(작성 중)가 저장되었습니다.");
        if (onSuccess) {
          onSuccess(data.business);
        } else {
          router.push(`/merchant/businesses/${data.business.id}`);
        }
      } else if (initialData) {
        // Edit mode (PATCH)
        // If approved store: only non-core operational fields can be updated
        const payload: Record<string, unknown> = {
          description: description.trim() || null,
          phone: phone.trim() || null,
          website_url: websiteUrl.trim() || null,
        };

        if (registrationNumber.trim()) {
          payload.registration_number = registrationNumber.trim();
        }

        if (!isApproved) {
          if (!hasValidCoordinates) {
            throw new Error("주소 검색을 통해 위치를 선택해 주세요.");
          }
          payload.name = name.trim();
          payload.category = category.trim();
          payload.road_address = roadAddress.trim();
          payload.jibun_address = jibunAddress.trim() || null;
          payload.address_detail = addressDetail.trim() || null;
          payload.latitude = latitude!;
          payload.longitude = longitude!;
        }

        const res = await fetch(`/api/v1/merchant/businesses/${initialData.id}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "x-idempotency-key": idempotencyKey,
          },
          body: JSON.stringify(payload),
        });

        const data = await res.json();
        if (!res.ok || !data.ok) {
          if (res.status === 401) {
            router.push(`/login?returnTo=/merchant/businesses/${initialData.id}&reason=login_required`);
            return;
          }
          throw new Error(data.error?.message || "가게 정보 수정에 실패했습니다.");
        }

        if (registrationNumber.trim()) {
          setHasSavedRegistrationNumber(true);
        }
        setSuccessBanner("가게 정보가 성공적으로 수정되었습니다.");
        if (onSuccess) {
          onSuccess(data.business);
        }
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "저장 중 오류가 발생했습니다.";
      setErrorBanner(msg);
    } finally {
      setIsSubmitting(false);
    }
  };

  // 2. 심사 요청하기 (Submit for Review)
  const handleSubmitReview = async () => {
    if (!initialData || isReadOnly || isApproved) return;
    if (!validateForm("submit")) return;

    if (!confirm("가게 정보를 검토하고 심사를 요청하시겠습니까? 심사 중에는 정보 수정이 제한됩니다.")) {
      return;
    }

    setIsSubmittingReview(true);
    setErrorBanner(null);
    setSuccessBanner(null);

    try {
      const hasFieldChanges =
        name.trim() !== (initialData.name ?? "") ||
        category.trim() !== (initialData.category ?? "") ||
        (description.trim() || null) !== (initialData.description ?? null) ||
        roadAddress.trim() !== (initialData.road_address ?? "") ||
        (jibunAddress.trim() || null) !== (initialData.jibun_address ?? null) ||
        (addressDetail.trim() || null) !== (initialData.address_detail ?? null) ||
        latitude !== initialData.latitude ||
        longitude !== initialData.longitude ||
        (phone.trim() || null) !== (initialData.phone ?? null) ||
        (websiteUrl.trim() || null) !== (initialData.website_url ?? null);

      if (hasFieldChanges && hasValidCoordinates) {
        const patchRes = await fetch(`/api/v1/merchant/businesses/${initialData.id}`, {
          method: "PATCH",
          headers: {
            "Content-Type": "application/json",
            "x-idempotency-key": crypto.randomUUID(),
          },
          body: JSON.stringify({
            name: name.trim(),
            category: category.trim(),
            description: description.trim() || null,
            road_address: roadAddress.trim(),
            jibun_address: jibunAddress.trim() || null,
            address_detail: addressDetail.trim() || null,
            latitude: latitude!,
            longitude: longitude!,
            phone: phone.trim() || null,
            website_url: websiteUrl.trim() || null,
          }),
        });
        const patchData = await patchRes.json();
        if (!patchRes.ok || !patchData.ok) {
          if (patchRes.status === 401) {
            router.push(`/login?returnTo=/merchant/businesses/${initialData.id}&reason=login_required`);
            return;
          }
          throw new Error(patchData.error?.message || "수정 내용 저장 후 심사 요청에 실패했습니다.");
        }
      }

      const trimmedRegNum = registrationNumber.trim();
      const idempotencyKey = crypto.randomUUID();
      const res = await fetch(`/api/v1/merchant/businesses/${initialData.id}/submit`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-idempotency-key": idempotencyKey,
        },
        body: JSON.stringify(
          trimmedRegNum ? { registration_number: trimmedRegNum } : {}
        ),
      });

      const data = await res.json();
      if (!res.ok || !data.ok) {
        if (res.status === 401) {
          router.push(`/login?returnTo=/merchant/businesses/${initialData.id}&reason=login_required`);
          return;
        }
        throw new Error(data.error?.message || "심사 요청에 실패했습니다.");
      }

      if (trimmedRegNum) {
        setHasSavedRegistrationNumber(true);
      }
      setSuccessBanner("관리자에게 심사 요청이 제출되었습니다. (심사 대기 중)");
      if (onSuccess) {
        onSuccess(data.business);
      } else {
        router.refresh();
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "심사 요청 중 오류가 발생했습니다.";
      setErrorBanner(msg);
    } finally {
      setIsSubmittingReview(false);
    }
  };

  return (
    <form onSubmit={handleSave} noValidate className="flex flex-col gap-5 text-sm" data-testid="business-form">
      {/* 알림 배너 */}
      {errorBanner && (
        <div
          role="alert"
          data-testid="business-form-error"
          className="rounded-xl border border-rose-300 bg-rose-50 p-3 text-xs text-rose-900 dark:border-rose-800 dark:bg-rose-950/50 dark:text-rose-200"
        >
          {errorBanner}
        </div>
      )}

      {successBanner && (
        <div
          role="status"
          data-testid="business-form-success"
          className="rounded-xl border border-emerald-300 bg-emerald-50 p-3 text-xs text-emerald-900 dark:border-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-200"
        >
          {successBanner}
        </div>
      )}

      {isApproved && (
        <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-200">
          ℹ️ 승인된 가게의 상호·업종·주소·위치 등 핵심 정보는 재심사 방지를 위해 직접 수정이 불가하며, 설명·전화·웹사이트 등 일반 운영 정보만 수정할 수 있습니다.
        </div>
      )}

      {isReadOnly && (
        <div className="rounded-xl border border-blue-200 bg-blue-50/70 p-3 text-xs text-blue-900 dark:border-blue-800 dark:bg-blue-950/30 dark:text-blue-200">
          ℹ️ 현재 가게는 {isPending ? "심사 대기 중" : "운영 정지 상태"}이므로 정보를 수정할 수 없습니다.
        </div>
      )}

      {/* 기본 정보 그룹 */}
      <section className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-900/60">
        <h2 className="text-sm font-bold text-slate-900 dark:text-white">기본 가게 정보</h2>

        {/* 상호명 */}
        <div>
          <label htmlFor="biz-name" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
            상호명 (가게 이름) <span className="text-rose-500">*</span>
          </label>
          <input
            id="biz-name"
            name="name"
            type="text"
            required
            disabled={isReadOnly || isApproved}
            value={name}
            aria-invalid={Boolean(fieldErrors.name)}
            aria-describedby={fieldErrors.name ? "biz-name-error" : undefined}
            onChange={(e) => {
              setName(e.target.value);
              if (e.target.value.trim()) clearFieldError("name");
            }}
            placeholder="예: 카페 휴지 수원역점"
            maxLength={100}
            className={`mt-1 flex min-h-[44px] w-full rounded-xl border bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-100 disabled:text-slate-500 dark:bg-slate-800 dark:text-white dark:disabled:bg-slate-900 ${
              fieldErrors.name ? "border-rose-500 ring-1 ring-rose-500/30" : "border-slate-300 dark:border-slate-700"
            }`}
          />
          {fieldErrors.name && (
            <p id="biz-name-error" role="alert" className="mt-1 text-xs font-medium text-rose-600 dark:text-rose-400">
              {fieldErrors.name}
            </p>
          )}
        </div>

        {/* 업종 */}
        <div>
          <label htmlFor="biz-category-select" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
            업종 분류 <span className="text-rose-500">*</span>
          </label>
          <div className="mt-1 flex flex-col gap-2 sm:flex-row">
            <select
              id="biz-category-select"
              aria-label="업종 분류 선택"
              disabled={isReadOnly || isApproved}
              value={categoryPreset}
              onChange={(e) => {
                const next = e.target.value;
                setCategoryPreset(next);
                if (next !== "기타") {
                  clearFieldError("category");
                }
              }}
              className="flex min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-white dark:disabled:bg-slate-900 sm:w-auto"
            >
              {BUSINESS_CATEGORY_PRESETS.map((preset) => (
                <option key={preset} value={preset}>
                  {preset}
                </option>
              ))}
              <option value="기타">직접 입력 (기타)</option>
            </select>
            <input
              id="biz-category"
              name="category"
              type="text"
              aria-label="직접 입력 업종명"
              required={isCustomCategoryActive}
              disabled={isReadOnly || isApproved || !isCustomCategoryActive}
              value={isCustomCategoryActive ? customCategory : categoryPreset}
              aria-invalid={Boolean(fieldErrors.category)}
              aria-describedby={fieldErrors.category ? "biz-category-error" : undefined}
              onChange={(e) => {
                if (!isCustomCategoryActive) return;
                setCustomCategory(e.target.value);
                if (e.target.value.trim()) clearFieldError("category");
              }}
              placeholder={
                isCustomCategoryActive
                  ? "업종을 직접 입력해 주세요 (예: 베이커리)"
                  : "선택한 업종 자동 적용됨"
              }
              maxLength={50}
              className={`flex min-h-[44px] w-full min-w-0 flex-1 rounded-xl border bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500 dark:bg-slate-800 dark:text-white dark:disabled:bg-slate-900/70 ${
                fieldErrors.category ? "border-rose-500 ring-1 ring-rose-500/30" : "border-slate-300 dark:border-slate-700"
              }`}
            />
          </div>
          {fieldErrors.category && (
            <p id="biz-category-error" role="alert" className="mt-1 text-xs font-medium text-rose-600 dark:text-rose-400">
              {fieldErrors.category}
            </p>
          )}
        </div>

        {/* 가게 설명 */}
        <div>
          <label htmlFor="biz-description" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
            가게 소개 (선택)
          </label>
          <textarea
            id="biz-description"
            name="description"
            disabled={isReadOnly}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            placeholder="가게 운영 시간, 화장실 위치 안내, 손님을 위한 간단한 소개를 입력해 주세요."
            rows={3}
            maxLength={1000}
            className="mt-1 flex w-full rounded-xl border border-slate-300 bg-white p-3 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-white dark:disabled:bg-slate-900"
          />
        </div>
      </section>

      {/* 위치 및 주소 그룹 */}
      <section className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-900/60">
        <h2 className="text-sm font-bold text-slate-900 dark:text-white">가게 위치 및 주소</h2>

        <AddressSearchField
          roadAddress={roadAddress}
          jibunAddress={jibunAddress}
          hasCoordinates={hasValidCoordinates}
          disabled={isReadOnly || isApproved}
          showJibunAddress={true}
          roadAddressInputId="biz-road-address"
          jibunAddressInputId="biz-jibun-address"
          roadAddressError={fieldErrors.road_address}
          coordinatesError={fieldErrors.coordinates}
          onSelectAddress={handleSelectAddress}
          addressSearchFn={addressSearchFn}
        />

        {/* 상세주소 (별도 입력) */}
        <div className="min-w-0">
          <label htmlFor="biz-address-detail" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
            상세주소 (층·호수 등, 선택)
          </label>
          <input
            id="biz-address-detail"
            name="address_detail"
            type="text"
            disabled={isReadOnly || isApproved}
            value={addressDetail}
            onChange={(e) => setAddressDetail(e.target.value)}
            placeholder="예: 1층 101호"
            maxLength={100}
            className="mt-1 flex min-h-[44px] w-full min-w-0 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-white dark:disabled:bg-slate-900"
          />
        </div>
      </section>

      {/* 연락처 및 검증 정보 그룹 */}
      <section className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-slate-50/60 p-4 dark:border-slate-800 dark:bg-slate-900/60">
        <h2 className="text-sm font-bold text-slate-900 dark:text-white">연락처 및 사업자 확인</h2>

        {/* 전화번호 */}
        <div>
          <label htmlFor="biz-phone" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
            가게 연락처 (전화번호)
          </label>
          <input
            id="biz-phone"
            name="phone"
            type="tel"
            disabled={isReadOnly}
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
            placeholder="예: 031-123-4567"
            maxLength={30}
            className="mt-1 flex min-h-[44px] w-full rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-white dark:disabled:bg-slate-900"
          />
        </div>

        {/* 웹사이트 URL */}
        <div>
          <label htmlFor="biz-website" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
            웹사이트 / SNS URL
          </label>
          <input
            id="biz-website"
            name="website_url"
            type="url"
            disabled={isReadOnly}
            value={websiteUrl}
            aria-invalid={Boolean(fieldErrors.website_url)}
            aria-describedby={fieldErrors.website_url ? "biz-website-error" : undefined}
            onChange={(e) => {
              const nextVal = e.target.value;
              setWebsiteUrl(nextVal);
              if (
                !nextVal.trim() ||
                (/^https?:\/\//i.test(nextVal.trim()) && nextVal.trim().length <= 300)
              ) {
                clearFieldError("website_url");
              }
            }}
            placeholder="예: https://instagram.com/my_cafe"
            maxLength={300}
            className={`mt-1 flex min-h-[44px] w-full rounded-xl border bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-100 dark:bg-slate-800 dark:text-white dark:disabled:bg-slate-900 ${
              fieldErrors.website_url ? "border-rose-500 ring-1 ring-rose-500/30" : "border-slate-300 dark:border-slate-700"
            }`}
          />
          {fieldErrors.website_url && (
            <p id="biz-website-error" role="alert" className="mt-1 text-xs font-medium text-rose-600 dark:text-rose-400">
              {fieldErrors.website_url}
            </p>
          )}
        </div>

        {/* 사업자등록번호 (신규 등록 및 임시저장/반려 수정 시 입력 가능, 심사 요청 시 필수) */}
        {(mode === "create" || !isApproved) && (
          <div>
            <label htmlFor="biz-reg-number" className="block text-xs font-semibold text-slate-700 dark:text-slate-300">
              사업자등록번호 <span className="text-rose-500">*</span>{" "}
              <span className="font-normal text-slate-500 dark:text-slate-400">
                (심사 신청 시 필수 · 임시저장은 선택)
              </span>
            </label>
            <input
              id="biz-reg-number"
              name="registration_number"
              type="text"
              required
              disabled={isReadOnly || isApproved}
              value={registrationNumber}
              aria-invalid={Boolean(fieldErrors.registration_number)}
              aria-describedby={
                fieldErrors.registration_number ? "biz-reg-error" : "biz-reg-hint"
              }
              onChange={(e) => {
                const nextVal = e.target.value;
                setRegistrationNumber(nextVal);
                const trimmed = nextVal.trim();
                if (
                  REGISTRATION_NUMBER_REGEX.test(trimmed) ||
                  (trimmed === "" && hasSavedRegistrationNumber)
                ) {
                  clearFieldError("registration_number");
                }
              }}
              placeholder={
                hasSavedRegistrationNumber
                  ? "이미 등록됨 · 변경 시 새 번호 입력 (예: 123-45-67890)"
                  : "예: 123-45-67890 (숫자 10자리)"
              }
              maxLength={12}
              className={`mt-1 flex min-h-[44px] w-full rounded-xl border bg-white px-3 py-2 text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:bg-slate-100 disabled:text-slate-500 dark:bg-slate-800 dark:text-white dark:disabled:bg-slate-900 ${
                fieldErrors.registration_number
                  ? "border-rose-500 ring-1 ring-rose-500/30"
                  : "border-slate-300 dark:border-slate-700"
              }`}
            />
            <p id="biz-reg-hint" className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
              {hasSavedRegistrationNumber
                ? "✓ 등록된 사업자등록번호가 안전하게 보관되어 있습니다. 변경이 필요한 경우에만 새로 입력해 주세요."
                : "* 사업자등록번호는 비공개 검증 근거로만 안전하게 저장되며, 일반 사용자 및 화면에 노출되지 않습니다."}
            </p>
            {fieldErrors.registration_number && (
              <p id="biz-reg-error" role="alert" className="mt-1 text-xs font-medium text-rose-600 dark:text-rose-400">
                {fieldErrors.registration_number}
              </p>
            )}
          </div>
        )}
      </section>

      {/* 조작 버튼 영역 */}
      <div className="flex flex-col gap-2.5 pt-2">
        {!isReadOnly && (
          <button
            type="submit"
            disabled={isSubmitting || isSubmittingReview}
            data-testid="business-form-submit-button"
            className="flex min-h-[48px] w-full items-center justify-center rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition hover:bg-blue-700 active:bg-blue-800 disabled:opacity-50"
          >
            {isSubmitting
              ? "저장 중..."
              : isEdit
              ? "수정 내용 저장하기"
              : "가게 등록 신청서 작성 (임시저장)"}
          </button>
        )}

        {/* 심사 요청 버튼 (Edit 모드에서 draft 또는 rejected 상태일 때 표시) */}
        {isEdit && (status === "draft" || status === "rejected") && (
          <button
            type="button"
            onClick={handleSubmitReview}
            disabled={isSubmitting || isSubmittingReview}
            data-testid="business-submit-review-button"
            className="flex min-h-[48px] w-full items-center justify-center rounded-xl border border-emerald-600 bg-emerald-50 px-4 py-3 text-sm font-semibold text-emerald-800 shadow-sm transition hover:bg-emerald-100 active:bg-emerald-200 disabled:opacity-50 dark:bg-emerald-950/50 dark:text-emerald-200"
          >
            {isSubmittingReview ? "심사 요청 제출 중..." : "🚀 관리자에게 심사 요청하기"}
          </button>
        )}

        <button
          type="button"
          onClick={() => router.push("/merchant/businesses")}
          className="flex min-h-[44px] w-full items-center justify-center rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-900 dark:text-slate-300"
        >
          목록으로 돌아가기
        </button>
      </div>
    </form>
  );
}
