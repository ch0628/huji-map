import { z } from "zod";
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * 카카오 무료 쿼터 기준 및 앱 전체 안전 차단 상한 (과금 방지 버퍼 포함)
 *
 * - 카카오 무료 제공량:
 *   - 주소 검색: 일 100,000회
 *   - 키워드 검색: 일 100,000회
 *   - 웹 지도 SDK: 일 300,000회
 *   - 전체 월간 쿼터: 월 3,000,000회 (일평균 100,000회 미만 유지 필요)
 */
export const KAKAO_FREE_QUOTAS = {
  dailyKeyword: 100_000,
  dailyAddress: 100_000,
  dailyMapSdk: 300_000,
  monthlyTotal: 3_000_000,
} as const;

export const KAKAO_APP_SAFETY_CAPS = {
  dailyKeyword: 40_000,
  dailyAddress: 40_000,
  dailyLocalCombined: 65_000,
  dailyMapSdk: 200_000,
  monthlyTotal: 2_400_000,
} as const;

export const kakaoQuotaReserveSchema = z
  .object({
    kind: z.enum(["search", "map_sdk"]).default("search"),
    keywordCalls: z.number().int().min(0).max(50).default(0),
    addressCalls: z.number().int().min(0).max(50).default(0),
    mapSdkCalls: z.number().int().min(0).max(10).default(0),
  })
  .refine(
    (data) => data.keywordCalls + data.addressCalls + data.mapSdkCalls > 0,
    { message: "최소 1건 이상의 호출 수를 지정해야 합니다." }
  );

export type KakaoQuotaReserveInput = z.infer<typeof kakaoQuotaReserveSchema>;

export interface KakaoQuotaDecision {
  allowed: boolean;
  reason: string | null;
  statDate: string;
  dailyKeywordUsed: number;
  dailyKeywordCap: number;
  dailyAddressUsed: number;
  dailyAddressCap: number;
  dailyLocalCombinedUsed: number;
  dailyLocalCombinedCap: number;
  dailyMapSdkUsed: number;
  dailyMapSdkCap: number;
  monthlyTotalUsed: number;
  monthlyTotalCap: number;
}

export class KakaoQuotaServiceError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 500) {
    super(message);
    this.name = "KakaoQuotaServiceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function parseRpcQuotaDecision(data: unknown): KakaoQuotaDecision {
  const row = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  return {
    allowed: Boolean(row.allowed),
    reason: typeof row.reason === "string" ? row.reason : null,
    statDate: typeof row.statDate === "string" ? row.statDate : new Date().toISOString().slice(0, 10),
    dailyKeywordUsed: Number(row.dailyKeywordUsed ?? 0),
    dailyKeywordCap: Number(row.dailyKeywordCap ?? KAKAO_APP_SAFETY_CAPS.dailyKeyword),
    dailyAddressUsed: Number(row.dailyAddressUsed ?? 0),
    dailyAddressCap: Number(row.dailyAddressCap ?? KAKAO_APP_SAFETY_CAPS.dailyAddress),
    dailyLocalCombinedUsed: Number(row.dailyLocalCombinedUsed ?? 0),
    dailyLocalCombinedCap: Number(
      row.dailyLocalCombinedCap ?? KAKAO_APP_SAFETY_CAPS.dailyLocalCombined
    ),
    dailyMapSdkUsed: Number(row.dailyMapSdkUsed ?? 0),
    dailyMapSdkCap: Number(row.dailyMapSdkCap ?? KAKAO_APP_SAFETY_CAPS.dailyMapSdk),
    monthlyTotalUsed: Number(row.monthlyTotalUsed ?? 0),
    monthlyTotalCap: Number(row.monthlyTotalCap ?? KAKAO_APP_SAFETY_CAPS.monthlyTotal),
  };
}

export async function reserveKakaoApiQuota(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: SupabaseClient<any>,
  rawInput: unknown
): Promise<KakaoQuotaDecision> {
  const parsed = kakaoQuotaReserveSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new KakaoQuotaServiceError(
      "VALIDATION_ERROR",
      parsed.error.issues[0]?.message || "유효하지 않은 카카오 쿼터 요청입니다.",
      400
    );
  }

  const { data, error } = await adminClient.rpc("reserve_kakao_api_quota", {
    p_keyword_count: parsed.data.keywordCalls,
    p_address_count: parsed.data.addressCalls,
    p_map_sdk_count: parsed.data.mapSdkCalls,
    p_mode: "reserve",
  });

  if (error) {
    throw new KakaoQuotaServiceError(
      "KAKAO_QUOTA_RPC_FAILED",
      "서비스 쿼터 확인 중 오류가 발생했습니다.",
      500
    );
  }

  return parseRpcQuotaDecision(data);
}

export async function getKakaoApiQuotaStatus(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  adminClient: SupabaseClient<any>
): Promise<KakaoQuotaDecision> {
  const { data, error } = await adminClient.rpc("reserve_kakao_api_quota", {
    p_keyword_count: 0,
    p_address_count: 0,
    p_map_sdk_count: 0,
    p_mode: "status",
  });

  if (error) {
    throw new KakaoQuotaServiceError(
      "KAKAO_QUOTA_RPC_FAILED",
      "서비스 쿼터 조회 중 오류가 발생했습니다.",
      500
    );
  }

  return parseRpcQuotaDecision(data);
}

export interface ClientQuotaReserveRequest {
  kind?: "search" | "map_sdk";
  keywordCalls: number;
  addressCalls: number;
  mapSdkCalls?: number;
}

export interface ClientQuotaReserveResponse {
  allowed: boolean;
  reason?: "rate_limit" | "quota" | "unavailable";
  message?: string;
}

export class KakaoQuotaBlockedError extends Error {
  readonly reason: "rate_limit" | "quota" | "unavailable";
  readonly status: number;

  constructor(
    message: string,
    reason: "rate_limit" | "quota" | "unavailable" = "quota",
    status = 429
  ) {
    super(message);
    this.name = "KakaoQuotaBlockedError";
    this.reason = reason;
    this.status = status;
  }
}

const KAKAO_QUOTA_ERROR_MSG_RE =
  /(?:429|TOO_MANY_REQUESTS|QUOTA|RATE_LIMIT|RequestThrottled|API\s*limit(?:\s+has\s+been)?\s+exceeded|(?:HTTP|status)\s*[:=]?\s*400\b|\bcode\s*[:=]?\s*-10\b|오류\s*코드\s*-10)/i;

/**
 * 카카오 자체 쿼터 초과 / 요청 제한 응답(HTTP 400 code:-10, HTTP 429 등) 여부를 판별한다.
 */
export function isKakaoQuotaOrRateLimitError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof KakaoQuotaBlockedError) return true;

  if (typeof err === "object") {
    const obj = err as Record<string, unknown>;
    const status = Number(obj.status ?? obj.httpStatus);
    const code = obj.code;
    const errorType = String(obj.errorType ?? obj.reason ?? "");
    const rawText = [
      errorType,
      obj.msg,
      obj.message,
      obj.error,
      obj.name,
    ]
      .filter((v) => v !== undefined && v !== null)
      .map((v) => String(v))
      .join(" ");

    if (status === 429) return true;
    if (code === -10 || code === "-10") return true;
    if (
      status === 400 &&
      (code === undefined ||
        code === null ||
        /quota|limit|throttl|exceed|too_many/i.test(rawText))
    ) {
      return true;
    }
    if (KAKAO_QUOTA_ERROR_MSG_RE.test(rawText)) {
      return true;
    }
  }

  const msg = err instanceof Error ? err.message : String(err);
  return KAKAO_QUOTA_ERROR_MSG_RE.test(msg);
}

export function createKakaoQuotaBlockedMessage(
  quota: ClientQuotaReserveResponse,
  fallbackMessage: string
): string {
  return quota.message && quota.message.trim().length > 0
    ? quota.message
    : fallbackMessage;
}

/**
 * 클라이언트(브라우저)에서 추가 카카오 검색 전 앱 전체 쿼터 및 IP 레이트 리밋 승인 요청
 */
export async function reserveKakaoQuotaFromClient(
  req: ClientQuotaReserveRequest,
  signal?: AbortSignal
): Promise<ClientQuotaReserveResponse> {
  const total = req.keywordCalls + req.addressCalls + (req.mapSdkCalls ?? 0);
  if (total <= 0) {
    return { allowed: true };
  }

  try {
    const res = await fetch("/api/v1/maps/kakao-quota", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        kind: req.kind ?? "search",
        keywordCalls: req.keywordCalls,
        addressCalls: req.addressCalls,
        mapSdkCalls: req.mapSdkCalls ?? 0,
      }),
      signal,
    });

    const json = await res.json().catch(() => null);

    if (res.status === 429) {
      const code = String(json?.error?.code ?? json?.data?.reason ?? "");
      if (code.includes("QUOTA")) {
        return {
          allowed: false,
          reason: "quota",
          message:
            json?.error?.message ||
            "서비스 일일/월간 무료 검색 한도에 도달해 공식 DB 화장실만 표시합니다.",
        };
      }
      return {
        allowed: false,
        reason: "rate_limit",
        message:
          json?.error?.message ||
          "단시간 검색 요청이 많아 잠시 후 다시 시도해 주세요.",
      };
    }

    if (res.ok && json?.data) {
      if (typeof json.data.allowed === "boolean") {
        if (!json.data.allowed) {
          return {
            allowed: false,
            reason: "quota",
            message: "서비스 무료 검색 한도에 도달해 공식 DB 화장실만 표시합니다.",
          };
        }
        return { allowed: true };
      }
      // 테스트 모킹 환경 등에서 generic { ok: true, data: { items: [] } } 응답 시 호환
      return { allowed: true };
    }

    // DB 미설정 로컬 개발(503 CONFIG_REQUIRED) 환경에서는 로컬 테스트/개발 허용
    if (res.status === 503 && json?.error?.code === "CONFIG_REQUIRED") {
      return { allowed: true };
    }

    // 운영 환경 장애 시에는 무료 쿼터 초과 방지를 위해 추가 카카오 호출 차단(fail-closed)
    return {
      allowed: false,
      reason: "unavailable",
      message: "검색 한도 확인에 일시 오류가 있어 공식 DB 화장실만 표시합니다.",
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") {
      throw err;
    }
    return {
      allowed: false,
      reason: "unavailable",
      message: "검색 한도 확인에 일시 오류가 있어 공식 DB 화장실만 표시합니다.",
    };
  }
}
