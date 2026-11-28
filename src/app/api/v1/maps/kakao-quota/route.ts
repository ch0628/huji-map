import crypto from "node:crypto";
import { NextResponse } from "next/server";
import { AuthGuardError, isSupabaseAuthConfigured, requireRole } from "@/lib/auth";
import { checkRateLimit } from "@/lib/events/rate-limiter";
import {
  getKakaoApiQuotaStatus,
  KakaoQuotaServiceError,
  kakaoQuotaReserveSchema,
  reserveKakaoApiQuota,
} from "@/lib/maps/kakao-quota";
import {
  createAdminClient,
  isServiceRoleConfigured,
} from "@/lib/supabase/server";

const EPHEMERAL_RATE_SALT = crypto.randomBytes(16).toString("hex");

function getClientIpBucketKey(request: Request, suffix: string): string {
  const rawIp =
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    request.headers.get("x-real-ip")?.trim() ||
    "anonymous";
  const hash = crypto
    .createHmac("sha256", EPHEMERAL_RATE_SALT)
    .update(rawIp)
    .digest("hex")
    .slice(0, 24);
  return `kakao_quota:${suffix}:${hash}`;
}

export async function POST(request: Request) {
  const requestId = crypto.randomUUID();

  if (!isSupabaseAuthConfigured() || !isServiceRoleConfigured()) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "CONFIG_REQUIRED",
          message: "카카오 쿼터 관리 설정이 필요합니다.",
        },
        requestId,
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "INVALID_JSON",
          message: "유효한 JSON 요청 본문이 필요합니다.",
        },
        requestId,
      },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  const parsed = kakaoQuotaReserveSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "VALIDATION_ERROR",
          message:
            parsed.error.issues[0]?.message ||
            "유효하지 않은 카카오 쿼터 요청입니다.",
        },
        requestId,
      },
      { status: 400, headers: { "Cache-Control": "no-store" } }
    );
  }

  // IP 단위 시간 기반 다중 윈도우 레이트 리밋 (연속 클릭·봇 대량 요청 방어)
  if (parsed.data.kind === "search") {
    const shortLimit = checkRateLimit(
      getClientIpBucketKey(request, "search_1m"),
      20,
      60_000
    );
    const longLimit = checkRateLimit(
      getClientIpBucketKey(request, "search_10m"),
      60,
      10 * 60_000
    );
    if (!shortLimit.allowed || !longLimit.allowed) {
      const retrySec = Math.max(
        1,
        Math.ceil(
          (!shortLimit.allowed ? shortLimit.resetMs : longLimit.resetMs) / 1000
        )
      );
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "RATE_LIMIT_EXCEEDED",
            message: `단시간 검색 요청이 많아 약 ${retrySec}초 후 다시 시도해 주세요.`,
          },
          requestId,
        },
        {
          status: 429,
          headers: {
            "Cache-Control": "no-store",
            "Retry-After": String(retrySec),
          },
        }
      );
    }
  } else {
    const sdkLimit = checkRateLimit(
      getClientIpBucketKey(request, "map_sdk_1m"),
      30,
      60_000
    );
    if (!sdkLimit.allowed) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: "RATE_LIMIT_EXCEEDED",
            message: "요청이 너무 많습니다. 잠시 후 다시 시도해 주세요.",
          },
          requestId,
        },
        { status: 429, headers: { "Cache-Control": "no-store" } }
      );
    }
  }

  try {
    const adminClient = createAdminClient();
    const decision = await reserveKakaoApiQuota(adminClient, parsed.data);

    if (!decision.allowed) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: decision.reason || "QUOTA_EXCEEDED",
            message:
              "서비스 일일/월간 무료 지도 검색 한도에 도달해 공식 DB 화장실만 표시합니다.",
          },
          data: decision,
          requestId,
        },
        { status: 429, headers: { "Cache-Control": "no-store" } }
      );
    }

    return NextResponse.json(
      {
        ok: true,
        data: decision,
        requestId,
      },
      { status: 200, headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    if (err instanceof KakaoQuotaServiceError) {
      return NextResponse.json(
        {
          ok: false,
          error: {
            code: err.code,
            message: err.message,
          },
          requestId,
        },
        { status: err.statusCode, headers: { "Cache-Control": "no-store" } }
      );
    }
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "INTERNAL_ERROR",
          message: "카카오 쿼터 확인 중 오류가 발생했습니다.",
        },
        requestId,
      },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}

export async function GET() {
  const requestId = crypto.randomUUID();
  if (!isSupabaseAuthConfigured() || !isServiceRoleConfigured()) {
    return NextResponse.json(
      {
        ok: false,
        error: {
          code: "CONFIG_REQUIRED",
          message: "카카오 쿼터 관리 설정이 필요합니다.",
        },
        requestId,
      },
      { status: 503, headers: { "Cache-Control": "no-store" } }
    );
  }

  try {
    await requireRole("admin");
    const adminClient = createAdminClient();
    const status = await getKakaoApiQuotaStatus(adminClient);
    return NextResponse.json(
      {
        ok: true,
        data: status,
        requestId,
      },
      { status: 200, headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    if (err instanceof AuthGuardError) {
      return NextResponse.json(
        {
          ok: false,
          error: { code: err.code, message: err.userMessage },
          requestId,
        },
        { status: err.status, headers: { "Cache-Control": "no-store" } }
      );
    }
    if (err instanceof KakaoQuotaServiceError) {
      return NextResponse.json(
        {
          ok: false,
          error: { code: err.code, message: err.message },
          requestId,
        },
        { status: err.statusCode, headers: { "Cache-Control": "no-store" } }
      );
    }
    return NextResponse.json(
      {
        ok: false,
        error: { code: "INTERNAL_ERROR", message: "쿼터 상태 조회 실패" },
        requestId,
      },
      { status: 500, headers: { "Cache-Control": "no-store" } }
    );
  }
}
