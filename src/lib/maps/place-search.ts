/**
 * 카카오 장소 검색 (kakao.maps.services.Places) 어댑터
 *
 * - 화장실 이름이 아닌 실제 지역/장소(역, 건물, 관광지 등)를 검색한다.
 * - 지도 SDK와 동일한 JS 키를 사용하며 `libraries=services`가 로드되어야 한다.
 */
import { isKakaoSdkLoaded, loadKakaoMapSdk } from "./kakao-sdk";
import {
  ClientQuotaReserveRequest,
  ClientQuotaReserveResponse,
  KakaoQuotaBlockedError,
  createKakaoQuotaBlockedMessage,
  isKakaoQuotaOrRateLimitError,
  reserveKakaoQuotaFromClient,
} from "./kakao-quota";

export interface PlaceSearchResult {
  readonly id: string;
  readonly name: string;
  readonly address: string;
  readonly category: string;
  readonly lat: number;
  readonly lng: number;
}

export interface SearchKakaoPlacesOptions {
  readonly quotaReserveFn?: (
    req: ClientQuotaReserveRequest,
    signal?: AbortSignal
  ) => Promise<ClientQuotaReserveResponse>;
  readonly signal?: AbortSignal;
}

export type PlaceSearchFn = (keyword: string) => Promise<PlaceSearchResult[]>;

/* eslint-disable @typescript-eslint/no-explicit-any */
export function mapKakaoPlaces(data: any[]): PlaceSearchResult[] {
  const out: PlaceSearchResult[] = [];
  for (const d of data ?? []) {
    const lat = Number(d?.y);
    const lng = Number(d?.x);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    out.push({
      id: String(d.id ?? `${lat},${lng}`),
      name: String(d.place_name ?? ""),
      address: String(d.road_address_name || d.address_name || ""),
      category: String(d.category_group_name || d.category_name || ""),
      lat,
      lng,
    });
  }
  return out;
}

export async function searchKakaoPlaces(
  keyword: string,
  options?: SearchKakaoPlacesOptions
): Promise<PlaceSearchResult[]> {
  const q = keyword.trim();
  if (!q) return [];

  const reserveFn = options?.quotaReserveFn ?? reserveKakaoQuotaFromClient;
  const quota = await reserveFn(
    { kind: "search", keywordCalls: 1, addressCalls: 0 },
    options?.signal
  );
  if (!quota.allowed) {
    throw new KakaoQuotaBlockedError(
      createKakaoQuotaBlockedMessage(
        quota,
        "검색 요청 한도에 도달해 카카오 장소 검색을 잠시 중단합니다."
      ),
      quota.reason ?? "quota",
      quota.reason === "unavailable" ? 503 : 429
    );
  }

  if (!isKakaoSdkLoaded()) {
    await loadKakaoMapSdk();
  }
  const services = window.kakao?.maps?.services;
  if (!services) {
    throw new Error("카카오 장소 검색 라이브러리를 불러오지 못했습니다.");
  }
  return new Promise<PlaceSearchResult[]>((resolve, reject) => {
    const places = new services.Places();
    places.keywordSearch(
      q,
      (data: any, status: string) => {
        if (status === services.Status.OK) {
          resolve(mapKakaoPlaces(data));
        } else if (status === services.Status.ZERO_RESULT) {
          resolve([]);
        } else if (
          isKakaoQuotaOrRateLimitError(data) ||
          isKakaoQuotaOrRateLimitError(status)
        ) {
          reject(
            new KakaoQuotaBlockedError(
              "카카오 API 요청 한도 초과(400/-10/429)로 장소 검색이 일시 제한되었습니다. 잠시 후 다시 시도해 주세요.",
              "rate_limit",
              400
            )
          );
        } else {
          reject(new Error("장소 검색에 실패했습니다."));
        }
      },
      { size: 10 }
    );
  });
}
