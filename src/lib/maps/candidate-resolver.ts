/**
 * Kakao Local API 실시간 위치 보완 및 직접 화장실 검색 모듈 (TASK 5)
 *
 * 보안·정책 원칙:
 * 1. 카카오 API로 확인한 좌표는 절대 DB, Redis, localStorage, sessionStorage, IndexedDB,
 *    로그, 분석 이벤트에 저장하지 않는다.
 * 2. 동일 이용 세션 내 JS 메모리(Map)에만 일시 보관하고 세션/페이지 종료 시 폐기한다.
 * 3. 대량 선조회·누적 수집을 금지한다. 시간 기반 슬라이딩 윈도우(1분 30회, 10분 120회),
 *    동시 2건, 타임아웃 3.5초 및 429/오류 시 즉시 쿨다운 보호 중단한다.
 * 4. 시설명·카테고리·주소 일치도와 현재 bounds 내부 여부를 검증하며, 공식 DB 핀과 중복되면 제외한다.
 */

import { isKakaoSdkLoaded, getKakaoMapApiKey, loadKakaoMapSdk } from "./kakao-sdk";
import { isKakaoQuotaOrRateLimitError } from "./kakao-quota";
import type { MapBounds } from "./types";
import type {
  PublicRestroomCandidateSummary,
  PublicRestroomSummary,
  RestroomLocationPrecision,
} from "@/lib/restrooms/types";

export const DEFAULT_CANDIDATE_RESOLVER_LIMITS = {
  maxCandidatesPerRequest: 15,
  maxCandidatesAfterRichDirect: 5,
  richDirectHitThreshold: 8,
  concurrency: 2,
  timeoutMs: 3500,
  /** 시간 기반 슬라이딩 윈도우 한도 (기존 고정 60회 누적 제한 대체) */
  shortWindowMs: 60_000,
  maxCallsPerShortWindow: 30,
  longWindowMs: 10 * 60_000,
  maxCallsPerLongWindow: 120,
  rateLimitCooldownMs: 60_000,
  /** 하위 호환용 기본 최대 윈도우 호출 수 */
  maxSessionCalls: 120,
  /** 직접 검색 키워드 및 페이지 상한 */
  directKeywords: ["화장실", "공중화장실"] as readonly string[],
  directPageSize: 15,
  maxDirectPagesPerKeyword: 3,
} as const;

export interface RawKakaoPlaceHit {
  id?: string;
  name: string;
  roadAddress: string;
  jibunAddress: string;
  lat: number;
  lng: number;
  categoryName?: string;
}

export interface RawKakaoAddressHit {
  roadAddress: string;
  jibunAddress: string;
  lat: number;
  lng: number;
}

export interface KakaoDirectSearchPageResult {
  hits: RawKakaoPlaceHit[];
  hasNextPage: boolean;
  currentPage: number;
  totalCount?: number;
}

export type KakaoKeywordSearchAdapter = (
  query: string,
  bounds: MapBounds,
  signal?: AbortSignal
) => Promise<RawKakaoPlaceHit[]>;

export type KakaoDirectKeywordSearchAdapter = (
  query: string,
  bounds: MapBounds,
  page: number,
  signal?: AbortSignal
) => Promise<KakaoDirectSearchPageResult>;

export type KakaoAddressSearchAdapter = (
  address: string,
  signal?: AbortSignal
) => Promise<RawKakaoAddressHit[]>;

export interface CachedCandidatePosition {
  lat: number;
  lng: number;
  precision: Exclude<RestroomLocationPrecision, "facility_official">;
  matchedRoadAddress: string | null;
}

export interface DirectSearchQueryCursor {
  nextPage: number;
  hasMore: boolean;
}

export interface DirectSearchViewportCursor {
  queries: Record<string, DirectSearchQueryCursor>;
}

export function createDirectSearchViewportCursor(): DirectSearchViewportCursor {
  const queries: Record<string, DirectSearchQueryCursor> = {};
  for (const kw of DEFAULT_CANDIDATE_RESOLVER_LIMITS.directKeywords) {
    queries[kw] = { nextPage: 1, hasMore: true };
  }
  return { queries };
}

export interface CandidateResolverRateLimitOptions {
  shortWindowMs?: number;
  maxCallsPerShortWindow?: number;
  longWindowMs?: number;
  maxCallsPerLongWindow?: number;
  rateLimitCooldownMs?: number;
  legacyFixedMaxCalls?: number;
}

export interface CandidateResolverSessionState {
  callsUsed: number;
  maxSessionCalls: number;
  successCount: number;
  failedCount: number;
  rateLimited: boolean;
  rateLimitedUntil?: number;
  /** 시간 기반 슬라이딩 윈도우 호출 시각(ms) */
  callTimestamps?: number[];
  rateLimitConfig?: Required<Omit<CandidateResolverRateLimitOptions, "legacyFixedMaxCalls">> & {
    legacyFixedMaxCalls?: number;
  };
  /** 순수 메모리 캐시 (sessionStorage / localStorage / IndexedDB / DB 사용 금지) */
  memoryCache: Map<string, CachedCandidatePosition | null>;
  /** 정상 검색 완료된 후보 ID (빈 결과 포함, 불필요한 재호출 방지용) */
  completedIds?: Set<string>;
  /** 타임아웃/네트워크 등 일시 실패 후보 ID (재시도 대상) */
  transientFailedIds?: Set<string>;
}

export function createCandidateResolverSessionState(
  optionsOrLegacyMaxCalls?: number | CandidateResolverRateLimitOptions
): CandidateResolverSessionState {
  const isLegacyNumber = typeof optionsOrLegacyMaxCalls === "number";
  const opts = isLegacyNumber ? {} : (optionsOrLegacyMaxCalls ?? {});
  const legacyFixedMaxCalls = isLegacyNumber
    ? optionsOrLegacyMaxCalls
    : opts.legacyFixedMaxCalls;

  const shortWindowMs =
    opts.shortWindowMs ?? DEFAULT_CANDIDATE_RESOLVER_LIMITS.shortWindowMs;
  const maxCallsPerShortWindow =
    opts.maxCallsPerShortWindow ??
    DEFAULT_CANDIDATE_RESOLVER_LIMITS.maxCallsPerShortWindow;
  const longWindowMs =
    opts.longWindowMs ?? DEFAULT_CANDIDATE_RESOLVER_LIMITS.longWindowMs;
  const maxCallsPerLongWindow =
    opts.maxCallsPerLongWindow ??
    DEFAULT_CANDIDATE_RESOLVER_LIMITS.maxCallsPerLongWindow;
  const rateLimitCooldownMs =
    opts.rateLimitCooldownMs ??
    DEFAULT_CANDIDATE_RESOLVER_LIMITS.rateLimitCooldownMs;

  return {
    callsUsed: 0,
    maxSessionCalls: legacyFixedMaxCalls ?? maxCallsPerLongWindow,
    successCount: 0,
    failedCount: 0,
    rateLimited: false,
    rateLimitedUntil: 0,
    callTimestamps: [],
    rateLimitConfig: {
      shortWindowMs,
      maxCallsPerShortWindow,
      longWindowMs,
      maxCallsPerLongWindow,
      rateLimitCooldownMs,
      legacyFixedMaxCalls,
    },
    memoryCache: new Map(),
    completedIds: new Set(),
    transientFailedIds: new Set(),
  };
}

function pruneAndCheckSessionLimit(
  state: CandidateResolverSessionState,
  now = Date.now()
): {
  quotaExceeded: boolean;
  rateLimited: boolean;
  retryAfterMs: number;
} {
  const cfg = state.rateLimitConfig ?? {
    shortWindowMs: DEFAULT_CANDIDATE_RESOLVER_LIMITS.shortWindowMs,
    maxCallsPerShortWindow:
      DEFAULT_CANDIDATE_RESOLVER_LIMITS.maxCallsPerShortWindow,
    longWindowMs: DEFAULT_CANDIDATE_RESOLVER_LIMITS.longWindowMs,
    maxCallsPerLongWindow:
      DEFAULT_CANDIDATE_RESOLVER_LIMITS.maxCallsPerLongWindow,
    rateLimitCooldownMs:
      DEFAULT_CANDIDATE_RESOLVER_LIMITS.rateLimitCooldownMs,
    legacyFixedMaxCalls:
      state.maxSessionCalls !== DEFAULT_CANDIDATE_RESOLVER_LIMITS.maxCallsPerLongWindow
        ? state.maxSessionCalls
        : undefined,
  };

  if (state.rateLimitedUntil && state.rateLimitedUntil > 0) {
    if (now < state.rateLimitedUntil) {
      state.rateLimited = true;
      return {
        quotaExceeded: false,
        rateLimited: true,
        retryAfterMs: state.rateLimitedUntil - now,
      };
    }
    // 429 쿨다운 만료 시 자동 복구
    state.rateLimited = false;
    state.rateLimitedUntil = 0;
  } else if (state.rateLimited) {
    return { quotaExceeded: false, rateLimited: true, retryAfterMs: cfg.rateLimitCooldownMs };
  }

  if (
    cfg.legacyFixedMaxCalls !== undefined &&
    state.callsUsed >= cfg.legacyFixedMaxCalls
  ) {
    return { quotaExceeded: true, rateLimited: false, retryAfterMs: cfg.shortWindowMs };
  }

  if (!state.callTimestamps) {
    state.callTimestamps = [];
  }
  state.callTimestamps = state.callTimestamps.filter(
    (ts) => now - ts < cfg.longWindowMs
  );

  const shortCalls = state.callTimestamps.filter(
    (ts) => now - ts < cfg.shortWindowMs
  );
  if (shortCalls.length >= cfg.maxCallsPerShortWindow) {
    const oldest = shortCalls[0] ?? now;
    return {
      quotaExceeded: true,
      rateLimited: false,
      retryAfterMs: Math.max(1000, cfg.shortWindowMs - (now - oldest)),
    };
  }

  if (state.callTimestamps.length >= cfg.maxCallsPerLongWindow) {
    const oldest = state.callTimestamps[0] ?? now;
    return {
      quotaExceeded: true,
      rateLimited: false,
      retryAfterMs: Math.max(1000, cfg.longWindowMs - (now - oldest)),
    };
  }

  return { quotaExceeded: false, rateLimited: false, retryAfterMs: 0 };
}

function recordSessionApiCall(
  state: CandidateResolverSessionState,
  now = Date.now()
): void {
  if (!state.callTimestamps) {
    state.callTimestamps = [];
  }
  state.callTimestamps.push(now);
  state.callsUsed += 1;
}

export function clearCandidateResolverSessionState(
  state: CandidateResolverSessionState
): void {
  state.memoryCache.clear();
  state.completedIds?.clear();
  state.transientFailedIds?.clear();
  state.callTimestamps = [];
}

export class KakaoRateLimitError extends Error {
  readonly status = 429;
  constructor(message = "카카오 API 요청 한도를 초과했습니다.") {
    super(message);
    this.name = "KakaoRateLimitError";
  }
}

function isKakaoRateLimitOrQuotaError(err: unknown): boolean {
  return err instanceof KakaoRateLimitError || isKakaoQuotaOrRateLimitError(err);
}

function isSignalAbortError(err: unknown, signal?: AbortSignal): boolean {
  return (
    Boolean(signal?.aborted) ||
    (err instanceof DOMException && err.name === "AbortError")
  );
}

function normalizeMatchText(value: string | null | undefined): string {
  if (!value) return "";
  return value
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/[^\p{L}\p{N}\s-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanAddressForGeocoding(
  raw: string | null | undefined,
  candidate?: Pick<PublicRestroomCandidateSummary, "sido_name" | "sigungu_name">
): string {
  if (!raw) return "";
  let cleaned = raw
    .normalize("NFKC")
    .replace(/\([^)]*\)/g, " ")
    .replace(/,\s*.*$/u, " ")
    .replace(/\s+\d+층.*$/u, " ")
    .replace(/\s+지하?\s*\d+층.*$/u, " ")
    .replace(/([로길])\s*지하\s*(\d+(?:-\d+)?)/u, "$1 $2")
    .replace(/([로길])(\d+(?:-\d+)?)(?=\s|$)/u, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();

  if (
    candidate &&
    cleaned.length >= 4 &&
    candidate.sigungu_name &&
    !cleaned.includes(candidate.sigungu_name.replace(/\s+/g, "")) &&
    !cleaned.includes(candidate.sigungu_name) &&
    !/^(?:서울|부산|대구|인천|광주|대전|울산|세종|경기|강원|충북|충남|전북|전남|경북|경남|제주)/u.test(
      cleaned
    )
  ) {
    cleaned = `${candidate.sido_name} ${candidate.sigungu_name} ${cleaned}`.trim();
  }

  return cleaned;
}

const DISTINCTIVE_POI_NAME_RE =
  /(?:공원|역|시장|주민센터|행정복지센터|복지센터|보건지소|보건소|도서관|체육관|문화센터|주차장|휴게소|선착장|구청|시청|군청|파출소|지구대|터미널|학교|병원|의료원|마트|백화점|박물관|미술관|복지관|회관|약수터|유원지|해수욕장|산책로|전망대)/u;

const PURE_GENERIC_NAME_RE =
  /^(?:(?:남녀공용|남여공용|공중|개방|간이|이동식|민간|유료|무료)\s*)*화장실(?:\s*(?:\d+호?|제\d+호?))?$/u;

const DESCRIPTIVE_LOCATION_NAME_RE =
  /(?:\d+리\s|건너|입구|좌측|우측|앞$|옆$|뒤$|삼거리|사거리|주유소|교회|성당|빌딩|상가|오피스텔|애니텔|프라자|타워)/u;

function hasStreetOrLotNumber(address: string): boolean {
  return /(?:로|길|동|리|가)\s*(?:산\s*)?\d+(?:-\d+)?(?:\s|,|$)/u.test(address);
}

function chooseSearchOrder(
  candidate: PublicRestroomCandidateSummary,
  cleanAddr: string
): { primary: "keyword" | "address"; skipKeyword: boolean } {
  const name = candidate.name.normalize("NFKC").trim();
  const skipKeyword = PURE_GENERIC_NAME_RE.test(name);
  if (skipKeyword && cleanAddr.length >= 5) {
    return { primary: "address", skipKeyword: true };
  }
  const hasDistinctivePoi = DISTINCTIVE_POI_NAME_RE.test(name);
  const hasNumberedAddress = cleanAddr.length >= 5 && hasStreetOrLotNumber(cleanAddr);
  if (
    hasNumberedAddress &&
    !hasDistinctivePoi &&
    (DESCRIPTIVE_LOCATION_NAME_RE.test(name) || name.length <= 12)
  ) {
    return { primary: "address", skipKeyword: false };
  }
  return { primary: "keyword", skipKeyword };
}

export function isCoordinateWithinBounds(
  lat: number,
  lng: number,
  bounds: MapBounds
): boolean {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return false;
  return (
    lat >= bounds.south &&
    lat <= bounds.north &&
    lng >= bounds.west &&
    lng <= bounds.east
  );
}

function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number
): number {
  const R = 6371000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) *
      Math.cos(toRad(lat2)) *
      Math.sin(dLng / 2) *
      Math.sin(dLng / 2);
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function tokenizeKorean(text: string): string[] {
  return normalizeMatchText(text)
    .split(" ")
    .filter((t) => t.length >= 2 && t !== "화장실" && t !== "공중화장실");
}

function extractAddressAnchorTokens(address: string | null | undefined): string[] {
  const norm = normalizeMatchText(address);
  if (!norm) return [];
  return norm.split(" ").filter((t) => /\d+/.test(t) || /(로|길|동|읍|면|리)$/u.test(t));
}

export function doesAddressResultMatchCandidate(
  candidate: PublicRestroomCandidateSummary,
  hitRoad: string,
  hitJibun: string
): boolean {
  const combinedHit = normalizeMatchText(`${hitRoad} ${hitJibun}`);
  if (!combinedHit) return false;

  // 시·군·구 확인 (복합시 공백 차이 허용: 예) '수원시팔달구' vs '수원시 팔달구')
  const combinedCompact = combinedHit.replace(/\s+/g, "");
  const sigunguCompact = normalizeMatchText(candidate.sigungu_name)
    .replace(/\s+/g, "")
    .replace(/(시|군|구)$/u, "");
  if (sigunguCompact.length >= 2 && !combinedCompact.includes(sigunguCompact)) {
    return false;
  }

  const targetAddr = candidate.road_address || candidate.jibun_address || candidate.normalized_address;
  const anchors = extractAddressAnchorTokens(targetAddr);
  if (anchors.length === 0) return true;

  let matched = 0;
  for (const token of anchors) {
    if (combinedHit.includes(token) || combinedCompact.includes(token.replace(/\s+/g, ""))) {
      matched += 1;
    }
  }
  return matched >= 1;
}

export function doesPlaceResultMatchCandidate(
  candidate: PublicRestroomCandidateSummary,
  hit: RawKakaoPlaceHit
): boolean {
  if (!doesAddressResultMatchCandidate(candidate, hit.roadAddress, hit.jibunAddress)) {
    // 주소 불일치 시 이름 유사도가 아주 높은지 재확인
    const candTokens = tokenizeKorean(candidate.name);
    const hitNorm = normalizeMatchText(hit.name);
    const sigunguShort = normalizeMatchText(candidate.sigungu_name)
      .replace(/\s+/g, "")
      .replace(/(시|군|구)$/u, "");
    const hitAddrCompact = normalizeMatchText(`${hit.roadAddress} ${hit.jibunAddress}`).replace(
      /\s+/g,
      ""
    );
    if (sigunguShort.length >= 2 && !hitAddrCompact.includes(sigunguShort)) {
      return false;
    }
    const nameHits = candTokens.filter((t) => hitNorm.includes(t)).length;
    return candTokens.length > 0 && nameHits >= Math.min(2, candTokens.length);
  }

  const candNorm = normalizeMatchText(candidate.name).replace(/공중화장실|개방화장실|화장실/gu, "").trim();
  const hitNorm = normalizeMatchText(hit.name);
  if (!candNorm) return true;
  if (hitNorm.includes(candNorm) || candNorm.includes(hitNorm)) return true;

  const candTokens = tokenizeKorean(candidate.name);
  if (candTokens.length === 0) return true;
  return candTokens.some((t) => hitNorm.includes(t));
}

export function isResolvedCandidateDuplicateOfOfficial(
  candidate: PublicRestroomCandidateSummary,
  lat: number,
  lng: number,
  officials: readonly PublicRestroomSummary[]
): boolean {
  const candAddrNorm = normalizeMatchText(
    candidate.road_address || candidate.jibun_address || candidate.normalized_address
  );
  const candNameNorm = normalizeMatchText(candidate.name);

  for (const off of officials) {
    const dist = haversineMeters(lat, lng, off.latitude, off.longitude);
    if (dist < 20) {
      return true;
    }
    if (dist < 50) {
      const offAddrNorm = normalizeMatchText(off.road_address);
      const offNameNorm = normalizeMatchText(off.name);
      if (
        (candAddrNorm.length >= 6 &&
          (offAddrNorm.includes(candAddrNorm) || candAddrNorm.includes(offAddrNorm))) ||
        candNameNorm === offNameNorm ||
        (candNameNorm.length >= 3 && offNameNorm.includes(candNameNorm))
      ) {
        return true;
      }
    }
  }
  return false;
}

function createWithTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException("Aborted", "AbortError"));
      return;
    }

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("카카오 위치 조회 시간이 초과되었습니다."));
    }, timeoutMs);

    const onAbort = () => {
      clearTimeout(timer);
      cleanup();
      reject(new DOMException("Aborted", "AbortError"));
    };

    const cleanup = () => {
      signal?.removeEventListener("abort", onAbort);
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    promise.then(
      (val) => {
        clearTimeout(timer);
        cleanup();
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        cleanup();
        reject(err);
      }
    );
  });
}

const NON_RESTROOM_NAME_RE =
  /(?:누수|배관|하수구|싱크대|교체|뚫는|뚫음|수리|시공|설비|인테리어|리모델링|욕실자재|도매|판매|매매|렌탈|스파이|몰카|탐지|방역|청소업체)/u;

const NON_RESTROOM_CATEGORY_RE =
  /(?:시공|배관|누수|제조|보안|건설|건축|인테리어|부동산|숙박|모텔|호텔|음식점|카페|주점|학원|병원|약국|쇼핑|마트|판매|용품|서비스,산업)/u;

/**
 * 카카오 키워드 직접 검색 결과 중 비화장실 업소(배관/누수/보안업체 등)를 제외하고
 * 실제 화장실 POI만 선별한다.
 */
export function isValidKakaoRestroomPlace(hit: RawKakaoPlaceHit): boolean {
  if (!Number.isFinite(hit.lat) || !Number.isFinite(hit.lng)) return false;
  const name = hit.name.normalize("NFKC").trim();
  if (!name || NON_RESTROOM_NAME_RE.test(name)) {
    return false;
  }

  const category = (hit.categoryName || "").normalize("NFKC").trim();
  if (category.length > 0) {
    if (category.includes("화장실")) {
      return true;
    }
    if (NON_RESTROOM_CATEGORY_RE.test(category)) {
      return false;
    }
    return /(?:공중|개방|간이|이동식|공용)?\s*화장실/u.test(name);
  }

  return true;
}

export function isKakaoDirectHitDuplicateOfExisting(
  hit: RawKakaoPlaceHit,
  existingRestrooms: readonly PublicRestroomSummary[]
): boolean {
  const hitNameNorm = normalizeMatchText(hit.name);
  const hitAddrNorm = normalizeMatchText(hit.roadAddress || hit.jibunAddress);

  for (const item of existingRestrooms) {
    if (hit.id && item.kakao_place_meta?.place_id === hit.id) {
      return true;
    }
    const dist = haversineMeters(hit.lat, hit.lng, item.latitude, item.longitude);
    const isOfficial = item.location_kind !== "candidate_reference";
    if (dist < (isOfficial ? 25 : 22)) {
      return true;
    }
    if (dist < 60) {
      const itemAddrNorm = normalizeMatchText(item.road_address);
      const itemNameNorm = normalizeMatchText(item.name);
      if (
        (hitAddrNorm.length >= 6 &&
          itemAddrNorm.length >= 6 &&
          (itemAddrNorm.includes(hitAddrNorm) || hitAddrNorm.includes(itemAddrNorm))) ||
        hitNameNorm === itemNameNorm ||
        (hitNameNorm.length >= 3 && itemNameNorm.includes(hitNameNorm)) ||
        (itemNameNorm.length >= 3 && hitNameNorm.includes(itemNameNorm))
      ) {
        return true;
      }
    }
  }
  return false;
}

export function findMatchingDirectHitForCandidate(
  candidate: PublicRestroomCandidateSummary,
  directHits: readonly RawKakaoPlaceHit[]
): RawKakaoPlaceHit | null {
  for (const hit of directHits) {
    if (doesPlaceResultMatchCandidate(candidate, hit)) {
      return hit;
    }
  }
  return null;
}

async function createDefaultKakaoAdapters(): Promise<{
  keywordSearchFn: KakaoKeywordSearchAdapter;
  directKeywordSearchFn: KakaoDirectKeywordSearchAdapter;
  addressSearchFn: KakaoAddressSearchAdapter;
}> {
  const kakao = await loadKakaoMapSdk();
  const services = kakao?.maps?.services;
  if (!kakao?.maps || !services) {
    throw new Error("카카오 지도 services 라이브러리를 사용할 수 없습니다.");
  }

  const places = new services.Places();
  const geocoder = new services.Geocoder();
  const Status = services.Status;

  const mapPlaceHit = (r: Record<string, unknown>): RawKakaoPlaceHit => ({
    id: r.id ? String(r.id) : undefined,
    name: String(r.place_name ?? ""),
    roadAddress: String(r.road_address_name ?? ""),
    jibunAddress: String(r.address_name ?? ""),
    lat: Number(r.y),
    lng: Number(r.x),
    categoryName: r.category_name ? String(r.category_name) : undefined,
  });

  const directKeywordSearchFn: KakaoDirectKeywordSearchAdapter = (
    query,
    bounds,
    page
  ) =>
    new Promise((resolve, reject) => {
      if (!kakao.maps) {
        reject(new Error("Kakao maps not ready"));
        return;
      }
      const kakaoBounds = new kakao.maps.LatLngBounds(
        new kakao.maps.LatLng(bounds.south, bounds.west),
        new kakao.maps.LatLng(bounds.north, bounds.east)
      );

      places.keywordSearch(
        query,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (result: any, status: string, pagination?: any) => {
          if (status === Status.OK) {
            resolve({
              hits: result.map(mapPlaceHit),
              hasNextPage:
                Boolean(pagination?.hasNextPage) &&
                page < DEFAULT_CANDIDATE_RESOLVER_LIMITS.maxDirectPagesPerKeyword,
              currentPage: Number(pagination?.current ?? page),
              totalCount:
                typeof pagination?.totalCount === "number"
                  ? pagination.totalCount
                  : undefined,
            });
          } else if (status === Status.ZERO_RESULT) {
            resolve({
              hits: [],
              hasNextPage: false,
              currentPage: page,
              totalCount: 0,
            });
          } else if (
            isKakaoQuotaOrRateLimitError(result) ||
            isKakaoQuotaOrRateLimitError(status)
          ) {
            reject(
              new KakaoRateLimitError(
                "카카오 API 요청 한도 초과(400/-10/429)로 검색을 중단합니다."
              )
            );
          } else {
            reject(new Error(`Kakao Places error: ${status}`));
          }
        },
        {
          bounds: kakaoBounds,
          size: DEFAULT_CANDIDATE_RESOLVER_LIMITS.directPageSize,
          page,
        }
      );
    });

  const keywordSearchFn: KakaoKeywordSearchAdapter = async (
    query,
    bounds,
    signal
  ) => {
    const res = await directKeywordSearchFn(query, bounds, 1, signal);
    return res.hits;
  };

  const addressSearchFn: KakaoAddressSearchAdapter = (address) =>
    new Promise((resolve, reject) => {
      geocoder.addressSearch(
        address,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (result: any, status: string) => {
          if (status === Status.OK) {
            resolve(
              result.map((r: any) => ({
                roadAddress: String(r.road_address?.address_name ?? ""),
                jibunAddress: String(r.address?.address_name ?? r.address_name ?? ""),
                lat: Number(r.y),
                lng: Number(r.x),
              }))
            );
          } else if (status === Status.ZERO_RESULT) {
            resolve([]);
          } else if (
            isKakaoQuotaOrRateLimitError(result) ||
            isKakaoQuotaOrRateLimitError(status)
          ) {
            reject(
              new KakaoRateLimitError(
                "카카오 API 요청 한도 초과(400/-10/429)로 검색을 중단합니다."
              )
            );
          } else {
            reject(new Error(`Kakao Geocoder error: ${status}`));
          }
        }
      );
    });

  return { keywordSearchFn, directKeywordSearchFn, addressSearchFn };
}

export interface DirectKakaoSearchOptions {
  bounds: MapBounds;
  officialRestrooms: readonly PublicRestroomSummary[];
  existingReferenceItems?: readonly PublicRestroomSummary[];
  sessionState: CandidateResolverSessionState;
  directCursor: DirectSearchViewportCursor;
  signal?: AbortSignal;
  timeoutMs?: number;
  directSearchFn?: KakaoDirectKeywordSearchAdapter;
  onResolvedItem?: (item: PublicRestroomSummary) => void;
}

export interface DirectKakaoSearchResult {
  items: PublicRestroomSummary[];
  rawHits: RawKakaoPlaceHit[];
  callsIssued: number;
  aborted: boolean;
  rateLimited: boolean;
  quotaExceeded: boolean;
  retryAfterMs: number;
  hasMore: boolean;
}

function toDirectKakaoRestroomSummary(
  hit: RawKakaoPlaceHit
): PublicRestroomSummary {
  const stableId =
    hit.id && hit.id.trim().length > 0
      ? hit.id.trim()
      : `${hit.lat.toFixed(6)},${hit.lng.toFixed(6)}`;
  return {
    id: `kakao:${stableId}`,
    type: "public",
    name: hit.name,
    road_address: hit.roadAddress || hit.jibunAddress || "주소 정보 확인 필요",
    address_detail: null,
    latitude: hit.lat,
    longitude: hit.lng,
    access_method: "open",
    gender_type: "unknown",
    wheelchair_accessible: null,
    baby_changing_available: null,
    sanitary_products_available: null,
    last_verified_at: null,
    business_id: null,
    location_kind: "candidate_reference",
    location_precision: "kakao_place",
    reference_origin: "kakao_direct",
    kakao_place_meta: {
      place_id: hit.id ?? null,
      category_name: hit.categoryName ?? null,
      attribution_text: "카카오맵 장소 검색",
    },
  };
}

/**
 * 현재 지도 bounds 내에서 카카오 키워드("화장실", "공중화장실") 직접 검색을 수행한다.
 * 반복 검색 시 아직 페이지가 남은 키워드의 다음 페이지를 이어서 탐색한다.
 */
export async function resolveDirectKakaoRestroomsInBounds(
  options: DirectKakaoSearchOptions
): Promise<DirectKakaoSearchResult> {
  const {
    bounds,
    officialRestrooms,
    existingReferenceItems = [],
    sessionState,
    directCursor,
    signal,
  } = options;
  const timeoutMs =
    options.timeoutMs ?? DEFAULT_CANDIDATE_RESOLVER_LIMITS.timeoutMs;

  const limitCheck = pruneAndCheckSessionLimit(sessionState);
  if (signal?.aborted) {
    return {
      items: [],
      rawHits: [],
      callsIssued: 0,
      aborted: true,
      rateLimited: limitCheck.rateLimited,
      quotaExceeded: limitCheck.quotaExceeded,
      retryAfterMs: limitCheck.retryAfterMs,
      hasMore: Object.values(directCursor.queries).some((q) => q.hasMore),
    };
  }

  if (limitCheck.rateLimited || limitCheck.quotaExceeded) {
    return {
      items: [],
      rawHits: [],
      callsIssued: 0,
      aborted: false,
      rateLimited: limitCheck.rateLimited,
      quotaExceeded: limitCheck.quotaExceeded,
      retryAfterMs: limitCheck.retryAfterMs,
      hasMore: Object.values(directCursor.queries).some((q) => q.hasMore),
    };
  }

  const pendingKeywords = Object.entries(directCursor.queries)
    .filter(
      ([, cur]) =>
        cur.hasMore &&
        cur.nextPage <= DEFAULT_CANDIDATE_RESOLVER_LIMITS.maxDirectPagesPerKeyword
    )
    .map(([kw, cur]) => ({ kw, page: cur.nextPage }));

  if (pendingKeywords.length === 0) {
    return {
      items: [],
      rawHits: [],
      callsIssued: 0,
      aborted: false,
      rateLimited: false,
      quotaExceeded: false,
      retryAfterMs: 0,
      hasMore: false,
    };
  }

  let directSearchFn = options.directSearchFn;
  if (!directSearchFn) {
    // 브라우저 테스트 등에서 Kakao JS SDK/키가 전혀 없는 경우 불필요한 실패 없이 안전하게 스킵
    if (!isKakaoSdkLoaded() && !getKakaoMapApiKey()) {
      for (const { kw } of pendingKeywords) {
        directCursor.queries[kw] = { nextPage: 1, hasMore: false };
      }
      return {
        items: [],
        rawHits: [],
        callsIssued: 0,
        aborted: false,
        rateLimited: false,
        quotaExceeded: false,
        retryAfterMs: 0,
        hasMore: false,
      };
    }
    try {
      const defaults = await createDefaultKakaoAdapters();
      directSearchFn = defaults.directKeywordSearchFn;
    } catch {
      return {
        items: [],
        rawHits: [],
        callsIssued: 0,
        aborted: Boolean(signal?.aborted),
        rateLimited: sessionState.rateLimited,
        quotaExceeded: false,
        retryAfterMs: 0,
        hasMore: Object.values(directCursor.queries).some((q) => q.hasMore),
      };
    }
  }

  const items: PublicRestroomSummary[] = [];
  const rawHits: RawKakaoPlaceHit[] = [];
  const existingPool: PublicRestroomSummary[] = [
    ...officialRestrooms,
    ...existingReferenceItems,
  ];

  let callsIssued = 0;
  let aborted = false;
  let quotaExceeded = false;
  let retryAfterMs = 0;

  const isRateLimit = (err: unknown): boolean => isKakaoRateLimitOrQuotaError(err);
  const isAbort = (err: unknown): boolean => isSignalAbortError(err, signal);

  for (const { kw, page } of pendingKeywords) {
    if (signal?.aborted) {
      aborted = true;
      break;
    }
    const status = pruneAndCheckSessionLimit(sessionState);
    if (status.rateLimited || status.quotaExceeded) {
      quotaExceeded = status.quotaExceeded;
      retryAfterMs = status.retryAfterMs;
      break;
    }

    recordSessionApiCall(sessionState);
    callsIssued += 1;

    try {
      const pageResult = await createWithTimeout(
        directSearchFn(kw, bounds, page, signal),
        timeoutMs,
        signal
      );

      if (signal?.aborted) {
        aborted = true;
        break;
      }

      const nextPage = pageResult.currentPage + 1;
      directCursor.queries[kw] = {
        nextPage,
        hasMore:
          Boolean(pageResult.hasNextPage) &&
          nextPage <= DEFAULT_CANDIDATE_RESOLVER_LIMITS.maxDirectPagesPerKeyword,
      };

      for (const hit of pageResult.hits) {
        if (
          !isValidKakaoRestroomPlace(hit) ||
          !isCoordinateWithinBounds(hit.lat, hit.lng, bounds)
        ) {
          continue;
        }
        rawHits.push(hit);
        if (isKakaoDirectHitDuplicateOfExisting(hit, existingPool)) {
          continue;
        }
        const summary = toDirectKakaoRestroomSummary(hit);
        existingPool.push(summary);
        items.push(summary);
        sessionState.successCount += 1;
        options.onResolvedItem?.(summary);
      }
    } catch (err) {
      if (isAbort(err)) {
        aborted = true;
        break;
      }
      sessionState.failedCount += 1;
      if (isRateLimit(err)) {
        const cooldown =
          sessionState.rateLimitConfig?.rateLimitCooldownMs ??
          DEFAULT_CANDIDATE_RESOLVER_LIMITS.rateLimitCooldownMs;
        sessionState.rateLimited = true;
        sessionState.rateLimitedUntil = Date.now() + cooldown;
        retryAfterMs = cooldown;
        break;
      }
      // 네트워크 등 일시 실패 시에는 현재 키워드 커서를 소진하지 않고 다음 재검색에서 재시도 가능
    }
  }

  const hasMore = Object.values(directCursor.queries).some((q) => q.hasMore);
  return {
    items,
    rawHits,
    callsIssued,
    aborted,
    rateLimited: sessionState.rateLimited,
    quotaExceeded,
    retryAfterMs,
    hasMore,
  };
}

export interface ResolveCandidatesOptions {
  bounds: MapBounds;
  officialRestrooms: readonly PublicRestroomSummary[];
  sessionState: CandidateResolverSessionState;
  signal?: AbortSignal;
  maxCandidates?: number;
  concurrency?: number;
  timeoutMs?: number;
  keywordSearchFn?: KakaoKeywordSearchAdapter;
  addressSearchFn?: KakaoAddressSearchAdapter;
  /** 직접 검색에서 이미 확보한 카카오 장소 결과 (중복 후보 API 호출 생략용) */
  directRawHits?: readonly RawKakaoPlaceHit[];
  /** 유효 참고 위치 1건 확인될 때마다 즉시 전달하는 점진 콜백 */
  onResolvedItem?: (item: PublicRestroomSummary) => void;
}

export interface ResolveCandidatesResult {
  items: PublicRestroomSummary[];
  attemptedCount: number;
  callsIssued: number;
  successCount: number;
  failedCount: number;
  aborted: boolean;
  rateLimited: boolean;
  quotaExceeded: boolean;
  retryAfterMs?: number;
  completedIds?: string[];
  transientFailedIds?: string[];
}

function toCandidateSummaryItem(
  candidate: PublicRestroomCandidateSummary,
  pos: CachedCandidatePosition
): PublicRestroomSummary {
  const displayAddress =
    pos.matchedRoadAddress ||
    candidate.road_address ||
    candidate.jibun_address ||
    `${candidate.sido_name} ${candidate.sigungu_name}`;

  return {
    id: `candidate:${candidate.id}`,
    type: "public",
    name: candidate.name,
    road_address: displayAddress,
    address_detail: null,
    latitude: pos.lat,
    longitude: pos.lng,
    access_method: "open",
    gender_type: candidate.gender_type,
    wheelchair_accessible: candidate.wheelchair_accessible,
    baby_changing_available: candidate.baby_changing_available,
    sanitary_products_available: null,
    last_verified_at: candidate.source_base_date,
    business_id: null,
    location_kind: "candidate_reference",
    location_precision: pos.precision,
    candidate_meta: {
      sido_name: candidate.sido_name,
      sigungu_name: candidate.sigungu_name,
      eupmyeondong_name: candidate.eupmyeondong_name,
      open_hours: candidate.open_hours,
      closed_days: candidate.closed_days,
      source_provider: candidate.source_provider,
      source_dataset_id: candidate.source_dataset_id,
      source_base_date: candidate.source_base_date,
      attribution_text: candidate.attribution_text,
      facility_hash: candidate.facility_hash,
      coordinate_status: "unlocated",
    },
  };
}

export async function resolveViewportCandidatesWithKakao(
  candidates: readonly PublicRestroomCandidateSummary[],
  options: ResolveCandidatesOptions
): Promise<ResolveCandidatesResult> {
  const maxCandidates = Math.min(
    Math.max(options.maxCandidates ?? DEFAULT_CANDIDATE_RESOLVER_LIMITS.maxCandidatesPerRequest, 1),
    20
  );
  const concurrency = Math.min(
    Math.max(options.concurrency ?? DEFAULT_CANDIDATE_RESOLVER_LIMITS.concurrency, 1),
    3
  );
  const timeoutMs = options.timeoutMs ?? DEFAULT_CANDIDATE_RESOLVER_LIMITS.timeoutMs;
  const { bounds, officialRestrooms, sessionState, signal, directRawHits = [] } = options;

  const initialLimit = pruneAndCheckSessionLimit(sessionState);

  if (signal?.aborted) {
    return {
      items: [],
      attemptedCount: 0,
      callsIssued: 0,
      successCount: 0,
      failedCount: 0,
      aborted: true,
      rateLimited: initialLimit.rateLimited,
      quotaExceeded: initialLimit.quotaExceeded,
      retryAfterMs: initialLimit.retryAfterMs,
    };
  }

  const sliced = candidates.slice(0, maxCandidates);
  if (sliced.length === 0) {
    return {
      items: [],
      attemptedCount: 0,
      callsIssued: 0,
      successCount: 0,
      failedCount: 0,
      aborted: false,
      rateLimited: initialLimit.rateLimited,
      quotaExceeded: false,
      retryAfterMs: 0,
    };
  }

  if (initialLimit.rateLimited || initialLimit.quotaExceeded) {
    return {
      items: [],
      attemptedCount: 0,
      callsIssued: 0,
      successCount: 0,
      failedCount: 0,
      aborted: false,
      rateLimited: initialLimit.rateLimited,
      quotaExceeded: initialLimit.quotaExceeded,
      retryAfterMs: initialLimit.retryAfterMs,
      completedIds: [],
      transientFailedIds: sliced.map((c) => c.id),
    };
  }

  let keywordSearchFn = options.keywordSearchFn;
  let addressSearchFn = options.addressSearchFn;

  if (!keywordSearchFn || !addressSearchFn) {
    try {
      const defaults = await createDefaultKakaoAdapters();
      keywordSearchFn = keywordSearchFn ?? defaults.keywordSearchFn;
      addressSearchFn = addressSearchFn ?? defaults.addressSearchFn;
    } catch {
      return {
        items: [],
        attemptedCount: 0,
        callsIssued: 0,
        successCount: 0,
        failedCount: 1,
        aborted: Boolean(signal?.aborted),
        rateLimited: sessionState.rateLimited,
        quotaExceeded: false,
      };
    }
  }

  const resolvedItems: PublicRestroomSummary[] = [];
  const completedIds: string[] = [];
  const transientFailedIds: string[] = [];
  if (!sessionState.completedIds) sessionState.completedIds = new Set();
  if (!sessionState.transientFailedIds) sessionState.transientFailedIds = new Set();

  const inFlightKeyword = new Map<string, Promise<RawKakaoPlaceHit[]>>();
  const inFlightAddress = new Map<string, Promise<RawKakaoAddressHit[]>>();

  let nextIndex = 0;
  let callsIssued = 0;
  let successCount = 0;
  let failedCount = 0;
  let aborted = false;
  let quotaExceeded = false;
  let retryAfterMs = 0;

  const isRateLimit = (err: unknown): boolean => isKakaoRateLimitOrQuotaError(err);

  const isAbort = (err: unknown): boolean => isSignalAbortError(err, signal);

  const runKeywordSearchOnce = async (placeQuery: string): Promise<RawKakaoPlaceHit[]> => {
    const key = normalizeMatchText(placeQuery);
    const existing = inFlightKeyword.get(key);
    if (existing) {
      return existing;
    }
    const status = pruneAndCheckSessionLimit(sessionState);
    if (status.rateLimited || status.quotaExceeded) {
      quotaExceeded = status.quotaExceeded;
      retryAfterMs = status.retryAfterMs;
      return [];
    }
    recordSessionApiCall(sessionState);
    callsIssued += 1;
    const p = createWithTimeout(keywordSearchFn!(placeQuery, bounds, signal), timeoutMs, signal);
    inFlightKeyword.set(key, p);
    try {
      return await p;
    } catch (err) {
      inFlightKeyword.delete(key);
      throw err;
    }
  };

  const runAddressSearchOnce = async (cleanAddr: string): Promise<RawKakaoAddressHit[]> => {
    const key = normalizeMatchText(cleanAddr);
    const existing = inFlightAddress.get(key);
    if (existing) {
      return existing;
    }
    const status = pruneAndCheckSessionLimit(sessionState);
    if (status.rateLimited || status.quotaExceeded) {
      quotaExceeded = status.quotaExceeded;
      retryAfterMs = status.retryAfterMs;
      return [];
    }
    recordSessionApiCall(sessionState);
    callsIssued += 1;
    const p = createWithTimeout(addressSearchFn!(cleanAddr, signal), timeoutMs, signal);
    inFlightAddress.set(key, p);
    try {
      return await p;
    } catch (err) {
      inFlightAddress.delete(key);
      throw err;
    }
  };

  const emitValidItem = (
    candidate: PublicRestroomCandidateSummary,
    pos: CachedCandidatePosition
  ) => {
    if (
      isCoordinateWithinBounds(pos.lat, pos.lng, bounds) &&
      !isResolvedCandidateDuplicateOfOfficial(candidate, pos.lat, pos.lng, officialRestrooms)
    ) {
      const summary = toCandidateSummaryItem(candidate, pos);
      resolvedItems.push(summary);
      options.onResolvedItem?.(summary);
    }
  };

  const worker = async () => {
    while (true) {
      if (signal?.aborted) {
        aborted = true;
        return;
      }
      const statusBefore = pruneAndCheckSessionLimit(sessionState);
      if (statusBefore.rateLimited) return;

      const idx = nextIndex++;
      if (idx >= sliced.length) return;
      const candidate = sliced[idx];

      // 1) 세션 내 메모리 캐시 재사용 (추가 API 호출 0)
      if (sessionState.memoryCache.has(candidate.id)) {
        const cached = sessionState.memoryCache.get(candidate.id);
        completedIds.push(candidate.id);
        sessionState.completedIds?.add(candidate.id);
        if (cached) {
          emitValidItem(candidate, cached);
        }
        continue;
      }

      // 1-b) 직접 검색 결과에 이미 포함된 후보라면 불필요한 개별 카카오 API 호출 생략 (0회)
      if (directRawHits.length > 0) {
        const directMatch = findMatchingDirectHitForCandidate(candidate, directRawHits);
        if (directMatch) {
          const matchedPos: CachedCandidatePosition = {
            lat: directMatch.lat,
            lng: directMatch.lng,
            precision: "kakao_place",
            matchedRoadAddress: directMatch.roadAddress || directMatch.jibunAddress || null,
          };
          sessionState.memoryCache.set(candidate.id, matchedPos);
          sessionState.completedIds?.add(candidate.id);
          sessionState.transientFailedIds?.delete(candidate.id);
          completedIds.push(candidate.id);
          // 직접 검색에서 이미 핀을 표시했으므로 중복 핀은 추가하지 않음 (메타 캐시만 기록)
          continue;
        }
      }

      const status = pruneAndCheckSessionLimit(sessionState);
      if (status.quotaExceeded) {
        quotaExceeded = true;
        retryAfterMs = status.retryAfterMs;
        transientFailedIds.push(candidate.id);
        sessionState.transientFailedIds?.add(candidate.id);
        continue;
      }

      let found: CachedCandidatePosition | null = null;
      const preferredRawAddr = hasStreetOrLotNumber(candidate.road_address || "")
        ? candidate.road_address
        : candidate.jibun_address || candidate.road_address;
      const cleanAddr = cleanAddressForGeocoding(preferredRawAddr, candidate);
      const placeQuery = `${candidate.sigungu_name} ${candidate.name}`.trim();
      const strategy = chooseSearchOrder(candidate, cleanAddr);

      const tryKeyword = async () => {
        if (strategy.skipKeyword || signal?.aborted || sessionState.rateLimited || quotaExceeded) {
          return;
        }
        const placeHits = await runKeywordSearchOnce(placeQuery);
        const matchedPlace = placeHits.find(
          (h) =>
            isCoordinateWithinBounds(h.lat, h.lng, bounds) &&
            doesPlaceResultMatchCandidate(candidate, h)
        );
        if (matchedPlace) {
          found = {
            lat: matchedPlace.lat,
            lng: matchedPlace.lng,
            precision: "kakao_place",
            matchedRoadAddress: matchedPlace.roadAddress || matchedPlace.jibunAddress || null,
          };
        }
      };

      const tryAddress = async () => {
        if (cleanAddr.length < 5 || signal?.aborted || sessionState.rateLimited || quotaExceeded) {
          return;
        }
        const addrHits = await runAddressSearchOnce(cleanAddr);
        const matchedAddr = addrHits.find(
          (h) =>
            isCoordinateWithinBounds(h.lat, h.lng, bounds) &&
            doesAddressResultMatchCandidate(candidate, h.roadAddress, h.jibunAddress)
        );
        if (matchedAddr) {
          found = {
            lat: matchedAddr.lat,
            lng: matchedAddr.lng,
            precision: "kakao_address",
            matchedRoadAddress: matchedAddr.roadAddress || matchedAddr.jibunAddress || null,
          };
        }
      };

      try {
        // 2) 후보의 주소/시설명 품질에 따라 addressSearch vs keywordSearch 동적 우선 실행
        //    1차 검색에서 유효 좌표가 확보되면 2차 불필요 호출 생략
        if (strategy.primary === "address") {
          await tryAddress();
          if (!found && !quotaExceeded && !signal?.aborted && !sessionState.rateLimited) {
            await tryKeyword();
          }
        } else {
          await tryKeyword();
          if (!found && !quotaExceeded && !signal?.aborted && !sessionState.rateLimited) {
            await tryAddress();
          }
        }

        if (signal?.aborted) {
          aborted = true;
          return;
        }

        if (quotaExceeded && !found) {
          transientFailedIds.push(candidate.id);
          sessionState.transientFailedIds?.add(candidate.id);
          continue;
        }

        sessionState.memoryCache.set(candidate.id, found);
        sessionState.completedIds?.add(candidate.id);
        sessionState.transientFailedIds?.delete(candidate.id);
        completedIds.push(candidate.id);

        if (found) {
          successCount += 1;
          sessionState.successCount += 1;
          emitValidItem(candidate, found);
        }
      } catch (err) {
        if (isAbort(err)) {
          aborted = true;
          return;
        }
        failedCount += 1;
        sessionState.failedCount += 1;
        // 일시 실패(타임아웃/네트워크/429)는 memoryCache에 저장하지 않고 재시도 가능 상태로 분리
        transientFailedIds.push(candidate.id);
        sessionState.transientFailedIds?.add(candidate.id);
        if (isRateLimit(err)) {
          const cooldown =
            sessionState.rateLimitConfig?.rateLimitCooldownMs ??
            DEFAULT_CANDIDATE_RESOLVER_LIMITS.rateLimitCooldownMs;
          sessionState.rateLimited = true;
          sessionState.rateLimitedUntil = Date.now() + cooldown;
          retryAfterMs = cooldown;
          return;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  return {
    items: resolvedItems,
    attemptedCount: sliced.length,
    callsIssued,
    successCount,
    failedCount,
    aborted,
    rateLimited: sessionState.rateLimited,
    quotaExceeded,
    retryAfterMs,
    completedIds,
    transientFailedIds,
  };
}
