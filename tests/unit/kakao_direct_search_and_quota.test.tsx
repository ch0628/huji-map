// @vitest-environment jsdom
import React from "react";
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, act } from "@testing-library/react";
import MapDiscoveryClient from "@/components/map/MapDiscoveryClient";
import MapCanvas from "@/components/map/MapCanvas";
import {
  createCandidateResolverSessionState,
  createDirectSearchViewportCursor,
  isValidKakaoRestroomPlace,
  resolveDirectKakaoRestroomsInBounds,
  resolveViewportCandidatesWithKakao,
  KakaoRateLimitError,
} from "@/lib/maps/candidate-resolver";
import {
  KakaoQuotaBlockedError,
  isKakaoQuotaOrRateLimitError,
  reserveKakaoApiQuota,
} from "@/lib/maps/kakao-quota";
import { searchKakaoPlaces } from "@/lib/maps/place-search";
import { searchKakaoAddresses } from "@/lib/maps/address-search";
import {
  KAKAO_SDK_SCRIPT_ID,
  resetKakaoSdkStateForTesting,
} from "@/lib/maps/kakao-sdk";
import { listViewportUnlocatedCandidates } from "@/lib/restrooms/candidate-service";
import type { MapBounds, MapProvider, MarkerOptions } from "@/lib/maps/types";
import type { PublicRestroomCandidateSummary, PublicRestroomSummary } from "@/lib/restrooms/types";

const PANGYO_BOUNDS: MapBounds = {
  south: 37.3868,
  west: 127.0999,
  north: 37.4028,
  east: 127.1220,
};

function createMockMapProvider(bounds: MapBounds = PANGYO_BOUNDS) {
  let currentBounds = bounds;
  let markers: MarkerOptions[] = [];
  const provider: MapProvider = {
    name: "mock-kakao",
    init: async () => {},
    destroy: () => {},
    getCenter: () => ({
      lat: (currentBounds.south + currentBounds.north) / 2,
      lng: (currentBounds.west + currentBounds.east) / 2,
    }),
    setCenter: () => {},
    getZoomLevel: () => 4,
    setZoomLevel: () => {},
    getBounds: () => currentBounds,
    fitBounds: (b) => {
      currentBounds = b;
    },
    setMarkers: (next) => {
      markers = [...next];
    },
    addMarker: () => {},
    removeMarker: () => {},
    clearMarkers: () => {
      markers = [];
    },
    relayout: () => {},
  };
  return {
    provider,
    getMarkers: () => markers,
    setBounds: (next: MapBounds) => {
      currentBounds = next;
    },
  };
}

function makeCandidate(overrides: Partial<PublicRestroomCandidateSummary> = {}): PublicRestroomCandidateSummary {
  return {
    id: "cand-pangyo-1",
    source_provider: "전국공중화장실표준데이터",
    source_dataset_id: "15012892",
    source_record_id: "PANGYO-1",
    name: "판교테크노파크공원 개방화장실",
    normalized_name: "판교테크노파크공원 개방화장실",
    road_address: "경기도 성남시 분당구 판교역로 203",
    jibun_address: "경기도 성남시 분당구 삼평동 669",
    normalized_address: "경기도 성남시 분당구 판교역로 203",
    sido_code: "41",
    sigungu_code: "31023",
    eupmyeondong_code: null,
    sido_name: "경기도",
    sigungu_name: "성남시분당구",
    eupmyeondong_name: "삼평동",
    facility_type: "개방화장실",
    open_hours: "24시간",
    closed_days: "연중무휴",
    gender_type: "separate",
    wheelchair_accessible: true,
    baby_changing_available: false,
    coordinate_status: "unlocated",
    facility_hash: `hash_${overrides.id ?? "pangyo_1"}_1234567890`,
    source_base_date: "2026-06-30",
    attribution_text: "경기도 성남시",
    ...overrides,
  };
}

describe("TASK 5 — 카카오 직접 검색, 판교 원인 수정, 시간 기반 호출 제한 및 글로벌 쿼터 가드", () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    global.fetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.startsWith("/api/v1/events") || url.startsWith("/api/v1/usage-counts")) {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      if (url.startsWith("/api/v1/restrooms?")) {
        return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
          status: 200,
        });
      }
      return new Response(JSON.stringify({ ok: true, data: { items: [] } }), {
        status: 200,
      });
    }) as typeof fetch;
  });

  afterEach(() => {
    cleanup();
    global.fetch = originalFetch;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("판교 뷰포트에서 숨겨진 kakao_geocode 행이 수정구 힌트를 왜곡하지 않고 분당구(31023)를 우선 포함해 후보를 조회한다", async () => {
    const mockDb = {
      from: (table: string) => {
        if (table === "restrooms") {
          const b = {
            select: () => b,
            eq: () => b,
            gte: () => b,
            lte: () => b,
            limit: async () => ({
              data: [
                // 수정구 경계 부근의 차단된 kakao_geocode 행 -> 힌트에서 제외되어야 함
                {
                  name: "고등동 임시행",
                  road_address: "경기도 성남시 수정구 고등동 100",
                  latitude: 37.41,
                  longitude: 127.105,
                  coordinate_source: "kakao_geocode",
                  coordinate_type: "geocoded",
                  coordinate_verification_status: "CANDIDATE",
                },
              ],
              error: null,
            }),
          };
          return b;
        }
        const filters: Array<(r: Record<string, unknown>) => boolean> = [];
        const rows: Array<Record<string, unknown>> = [
          makeCandidate({ id: "bundang-1", sigungu_code: "31023", sigungu_name: "성남시분당구" }) as unknown as Record<string, unknown>,
          makeCandidate({
            id: "sujeong-1",
            sigungu_code: "31021",
            sigungu_name: "성남시수정구",
            name: "시흥동행정복지센터",
            road_address: "경기도 성남시 수정구 여수대로 56번길 6",
            eupmyeondong_name: "시흥동",
          }) as unknown as Record<string, unknown>,
        ];
        const b = {
          select: () => b,
          eq: (col: string, val: unknown) => {
            filters.push((r) => r[col] === val);
            return b;
          },
          in: (col: string, vals: unknown[]) => {
            filters.push((r) => vals.includes(r[col]));
            return b;
          },
          not: () => b,
          or: () => b,
          order: () => b,
          limit: async () => ({
            data: rows.filter((r) => filters.every((fn) => fn(r))),
            error: null,
          }),
        };
        return b;
      },
    } as never;

    const result = await listViewportUnlocatedCandidates(mockDb, {
      bounds: PANGYO_BOUNDS,
      limit: 15,
    });

    expect(result.regionCodes[0]).toBe("31023");
    expect(result.items.some((i) => i.sigungu_code === "31023")).toBe(true);
  });

  it("직접 검색에서 비화장실 POI(배관·누수·보안업체)를 제외하고, 공식 DB 중복 제거 및 다음 페이지 탐색과 후보 API 생략을 수행한다", async () => {
    expect(
      isValidKakaoRestroomPlace({
        name: "하수구막힘고압세척싱크대막힘화장실누수변기 배관뚫는곳",
        roadAddress: "",
        jibunAddress: "경기 수원시",
        lat: 37.26,
        lng: 127.03,
        categoryName: "서비스,산업 > 건설,건축 > 시공업체 > 배관,누수시공",
      })
    ).toBe(false);
    expect(
      isValidKakaoRestroomPlace({
        name: "한국스파이존",
        roadAddress: "",
        jibunAddress: "서울 강남구",
        lat: 37.49,
        lng: 127.02,
        categoryName: "서비스,산업 > 제조업 > 전기,전자 > 보안제품",
      })
    ).toBe(false);
    expect(
      isValidKakaoRestroomPlace({
        name: "판교테크노파크공원 개방화장실",
        roadAddress: "경기 성남시 분당구 판교역로 203",
        jibunAddress: "경기 성남시 분당구 삼평동 669",
        lat: 37.3995,
        lng: 127.1073,
        categoryName: "가정,생활 > 화장실",
      })
    ).toBe(true);

    const sessionState = createCandidateResolverSessionState();
    const directCursor = createDirectSearchViewportCursor();
    const official: PublicRestroomSummary = {
      id: "off-1",
      type: "public",
      name: "화랑공원 개방화장실",
      road_address: "경기 성남시 분당구 삼평동 637-2",
      address_detail: null,
      latitude: 37.3959,
      longitude: 127.1039,
      access_method: "open",
      gender_type: "separate",
      wheelchair_accessible: true,
      baby_changing_available: false,
      sanitary_products_available: null,
      last_verified_at: "2026-06-30",
      business_id: null,
    };

    const directSearchFn = vi.fn(async (query: string, _bounds: MapBounds, page: number) => {
      if (query === "화장실" && page === 1) {
        return {
          hits: [
            {
              id: "k-1",
              name: "판교테크노파크공원 개방화장실",
              roadAddress: "경기 성남시 분당구 판교역로 203",
              jibunAddress: "경기 성남시 분당구 삼평동 669",
              lat: 37.3995,
              lng: 127.1073,
              categoryName: "가정,생활 > 화장실",
            },
            {
              // 공식 DB 핀과 10m 이내 중복 -> 제외되어야 함
              id: "k-dup-official",
              name: "화랑공원 개방화장실2",
              roadAddress: "경기 성남시 분당구 삼평동 637-2",
              jibunAddress: "",
              lat: 37.39591,
              lng: 127.10391,
              categoryName: "가정,생활 > 화장실",
            },
            {
              // 배관 업체 -> 제외되어야 함
              id: "k-plumbing",
              name: "화장실누수수리",
              roadAddress: "경기 성남시 분당구 삼평동 650",
              jibunAddress: "",
              lat: 37.398,
              lng: 127.11,
              categoryName: "서비스,산업 > 건설,건축 > 시공업체",
            },
          ],
          hasNextPage: true,
          currentPage: 1,
          totalCount: 2,
        };
      }
      if (query === "화장실" && page === 2) {
        return {
          hits: [
            {
              id: "k-2",
              name: "낙생대공원 개방화장실",
              roadAddress: "",
              jibunAddress: "경기 성남시 분당구 백현동 523",
              lat: 37.3875,
              lng: 127.1076,
              categoryName: "가정,생활 > 화장실",
            },
          ],
          hasNextPage: false,
          currentPage: 2,
          totalCount: 2,
        };
      }
      return { hits: [], hasNextPage: false, currentPage: page, totalCount: 0 };
    });

    // 1차 직접 검색 -> '화장실' 1p + '공중화장실' 1p (2회 호출)
    const pass1 = await resolveDirectKakaoRestroomsInBounds({
      bounds: PANGYO_BOUNDS,
      officialRestrooms: [official],
      sessionState,
      directCursor,
      directSearchFn,
    });
    expect(pass1.callsIssued).toBe(2);
    expect(pass1.items).toHaveLength(1);
    expect(pass1.items[0].id).toBe("kakao:k-1");
    expect(pass1.items[0].reference_origin).toBe("kakao_direct");
    expect(pass1.hasMore).toBe(true);

    // 직접 검색으로 이미 찾은 후보는 Stage 3 후보 해결 시 카카오 API를 0회 호출하고 스킵
    const candKeywordSpy = vi.fn();
    const candAddrSpy = vi.fn();
    const candRes = await resolveViewportCandidatesWithKakao([makeCandidate()], {
      bounds: PANGYO_BOUNDS,
      officialRestrooms: [official],
      sessionState,
      directRawHits: pass1.rawHits,
      keywordSearchFn: candKeywordSpy,
      addressSearchFn: candAddrSpy,
    });
    expect(candKeywordSpy).not.toHaveBeenCalled();
    expect(candAddrSpy).not.toHaveBeenCalled();
    expect(candRes.callsIssued).toBe(0);
    expect(candRes.completedIds).toContain("cand-pangyo-1");

    // 2차 반복 검색 -> 이미 끝난 '공중화장실'은 건너뛰고 '화장실' 2페이지만 1회 호출
    const pass2 = await resolveDirectKakaoRestroomsInBounds({
      bounds: PANGYO_BOUNDS,
      officialRestrooms: [official],
      existingReferenceItems: pass1.items,
      sessionState,
      directCursor,
      directSearchFn,
    });
    expect(pass2.callsIssued).toBe(1);
    expect(pass2.items.map((i) => i.id)).toEqual(["kakao:k-2"]);
    expect(pass2.hasMore).toBe(false);

    // 3차 반복 검색 -> 모든 페이지 종료 후 0회 호출
    const pass3 = await resolveDirectKakaoRestroomsInBounds({
      bounds: PANGYO_BOUNDS,
      officialRestrooms: [official],
      existingReferenceItems: [...pass1.items, ...pass2.items],
      sessionState,
      directCursor,
      directSearchFn,
    });
    expect(pass3.callsIssued).toBe(0);
  });

  it("시간 기반 슬라이딩 윈도우 호출 제한 및 429 쿨다운은 시간 경과 후 자동 복구되어 타 지역 이동 시 재검색 가능하다", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-28T10:00:00Z"));

    const sessionState = createCandidateResolverSessionState({
      shortWindowMs: 60_000,
      maxCallsPerShortWindow: 2,
      longWindowMs: 600_000,
      maxCallsPerLongWindow: 10,
      rateLimitCooldownMs: 30_000,
    });

    const directSearchFn = vi.fn(async (q: string, _b: MapBounds, page: number) => ({
      hits:
        q === "화장실"
          ? [
              {
                id: `k-${Date.now()}-${page}`,
                name: "개방화장실",
                roadAddress: "경기 성남시 분당구 삼평동 657",
                jibunAddress: "",
                lat: 37.3976,
                lng: 127.1125,
                categoryName: "가정,생활 > 화장실",
              },
            ]
          : [],
      hasNextPage: false,
      currentPage: page,
    }));

    // 첫 번째 지역 검색: 2회 호출 (1분 2회 한도 소진)
    const r1 = await resolveDirectKakaoRestroomsInBounds({
      bounds: PANGYO_BOUNDS,
      officialRestrooms: [],
      sessionState,
      directCursor: createDirectSearchViewportCursor(),
      directSearchFn,
    });
    expect(r1.callsIssued).toBe(2);
    expect(r1.quotaExceeded).toBe(false);

    // 즉시 두 번째 지역 이동 검색: 단시간 한도 초과로 차단됨
    const r2 = await resolveDirectKakaoRestroomsInBounds({
      bounds: PANGYO_BOUNDS,
      officialRestrooms: [],
      sessionState,
      directCursor: createDirectSearchViewportCursor(),
      directSearchFn,
    });
    expect(r2.quotaExceeded).toBe(true);
    expect(r2.callsIssued).toBe(0);

    // 61초 경과 후: 자동 복구되어 다시 정상 검색 가능
    vi.advanceTimersByTime(61_000);
    const r3 = await resolveDirectKakaoRestroomsInBounds({
      bounds: PANGYO_BOUNDS,
      officialRestrooms: [],
      sessionState,
      directCursor: createDirectSearchViewportCursor(),
      directSearchFn,
    });
    expect(r3.quotaExceeded).toBe(false);
    expect(r3.callsIssued).toBe(2);

    // 61초 경과 후 429 발생 -> 30초 쿨다운 동안 차단 후 경과 시 자동 복구
    vi.advanceTimersByTime(61_000);
    const r4 = await resolveDirectKakaoRestroomsInBounds({
      bounds: PANGYO_BOUNDS,
      officialRestrooms: [],
      sessionState,
      directCursor: createDirectSearchViewportCursor(),
      directSearchFn: async () => {
        throw new KakaoRateLimitError();
      },
    });
    expect(r4.rateLimited).toBe(true);

    // 61초 경과 시 429 쿨다운 및 1분 슬라이딩 윈도우 모두 복구되어 2회 정상 호출
    vi.advanceTimersByTime(61_000);
    const r5 = await resolveDirectKakaoRestroomsInBounds({
      bounds: PANGYO_BOUNDS,
      officialRestrooms: [],
      sessionState,
      directCursor: createDirectSearchViewportCursor(),
      directSearchFn,
    });
    expect(r5.rateLimited).toBe(false);
    expect(r5.callsIssued).toBe(2);
  });

  it("앱 전체 쿼터 가드(reserveKakaoApiQuota)는 무료 한도 초과 시 allowed=false를 반환한다", async () => {
    const mockAdmin = {
      rpc: vi.fn(async (_fn: string, args: Record<string, unknown>) => {
        if (args.p_keyword_count === 2) {
          return {
            data: {
              allowed: true,
              reason: null,
              statDate: "2026-11-28",
              dailyKeywordUsed: 2,
              dailyKeywordCap: 40000,
              dailyAddressUsed: 0,
              dailyAddressCap: 40000,
              dailyLocalCombinedUsed: 2,
              dailyLocalCombinedCap: 65000,
              dailyMapSdkUsed: 0,
              dailyMapSdkCap: 200000,
              monthlyTotalUsed: 2,
              monthlyTotalCap: 2400000,
            },
            error: null,
          };
        }
        return {
          data: {
            allowed: false,
            reason: "DAILY_KEYWORD_QUOTA_EXCEEDED",
            statDate: "2026-11-28",
            dailyKeywordUsed: 40000,
            dailyKeywordCap: 40000,
            dailyAddressUsed: 0,
            dailyAddressCap: 40000,
            dailyLocalCombinedUsed: 40000,
            dailyLocalCombinedCap: 65000,
            dailyMapSdkUsed: 0,
            dailyMapSdkCap: 200000,
            monthlyTotalUsed: 40000,
            monthlyTotalCap: 2400000,
          },
          error: null,
        };
      }),
    };

    const ok = await reserveKakaoApiQuota(mockAdmin as never, {
      kind: "search",
      keywordCalls: 2,
      addressCalls: 0,
    });
    expect(ok.allowed).toBe(true);

    const blocked = await reserveKakaoApiQuota(mockAdmin as never, {
      kind: "search",
      keywordCalls: 1,
      addressCalls: 0,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.reason).toBe("DAILY_KEYWORD_QUOTA_EXCEEDED");
  });

  it("MapDiscoveryClient: 판교(공식 DB 0건)에서 직접 검색 + 반복 페이지 탐색 + 카카오 참고 위치/출처 표시 + 글로벌 쿼터 보호를 통합 수행한다", async () => {
    const harness = createMockMapProvider(PANGYO_BOUNDS);
    const directKakaoSearchFn = vi.fn(async (query: string, _bounds: MapBounds, page: number) => {
      if (query === "화장실" && page === 1) {
        return {
          hits: [
            {
              id: "pangyo-kakao-1",
              name: "판교테크노파크공원 개방화장실",
              roadAddress: "경기 성남시 분당구 판교역로 203",
              jibunAddress: "경기 성남시 분당구 삼평동 669",
              lat: 37.3995,
              lng: 127.1073,
              categoryName: "가정,생활 > 화장실",
            },
          ],
          hasNextPage: true,
          currentPage: 1,
        };
      }
      if (query === "화장실" && page === 2) {
        return {
          hits: [
            {
              id: "pangyo-kakao-2",
              name: "낙생대공원 개방화장실",
              roadAddress: "",
              jibunAddress: "경기 성남시 분당구 백현동 523",
              lat: 37.3875,
              lng: 127.1076,
              categoryName: "가정,생활 > 화장실",
            },
          ],
          hasNextPage: false,
          currentPage: 2,
        };
      }
      return { hits: [], hasNextPage: false, currentPage: page };
    });

    const candidateFetchFn = vi.fn(async () => ({
      items: [],
      regionCodes: ["31023"],
      regionNames: ["경기도 성남시분당구"],
      tooWide: false,
      totalReturned: 0,
      nextCursor: null,
      hasMore: false,
    }));

    let allowQuota = true;
    const quotaReserveFn = vi.fn(async () =>
      allowQuota
        ? { allowed: true }
        : {
            allowed: false,
            reason: "quota" as const,
            message: "서비스 무료 검색 한도에 도달해 공식 DB 화장실만 표시합니다.",
          }
    );

    render(
      <MapDiscoveryClient
        providerFactory={() => harness.provider}
        candidateFetchFn={candidateFetchFn}
        directKakaoSearchFn={directKakaoSearchFn}
        quotaReserveFn={quotaReserveFn}
      />
    );

    // 초기 진입 시 공식 DB 0곳, 카카오 자동 호출 0회
    await waitFor(() => {
      expect(screen.getByText("이 지역에 등록된 화장실 없음")).toBeTruthy();
    });
    expect(directKakaoSearchFn).not.toHaveBeenCalled();

    // 1차 사용자 추가 검색 ('같은 지역 더 찾아보기') -> 1페이지 확보 (1곳)
    fireEvent.click(screen.getByTestId("search-more-candidates-btn"));
    await waitFor(() => {
      expect(screen.getByText("이 지역 화장실 1곳")).toBeTruthy();
    });

    // 바텀시트에서 카카오 참고 위치 뱃지 및 출처 표시 확인
    fireEvent.click(screen.getByTestId("bottom-sheet-toggle-btn"));
    expect(screen.getByTestId("restroom-type-candidate-badge").textContent).toContain(
      "카카오 검색 참고 위치"
    );
    expect(screen.getByTestId("candidate-reference-guidance-note").textContent).toContain(
      "카카오맵"
    );

    // 2차 반복 검색 -> 2페이지 확보 (총 2곳) 및 탐색 완료 배지
    fireEvent.click(screen.getByTestId("search-more-candidates-btn"));
    await waitFor(() => {
      expect(screen.getByText("이 지역 화장실 2곳")).toBeTruthy();
      expect(screen.getByTestId("candidate-search-status-pill").textContent).toContain(
        "탐색 완료"
      );
    });

    // 다른 지역 이동 후 글로벌 무료 한도 초과 응답 시 -> 안전 차단 배지 표시 및 기존 기능 유지
    allowQuota = false;
    act(() => {
      harness.setBounds({
        south: 37.49,
        west: 127.02,
        north: 37.506,
        east: 127.042,
      });
    });
    fireEvent.click(screen.getByTestId("map-zoom-out-btn"));
    fireEvent.click(screen.getByTestId("search-this-area-btn"));

    await waitFor(() => {
      expect(screen.getByTestId("candidate-search-status-pill").textContent).toContain(
        "무료 검색 한도 도달"
      );
    });
  });
});

describe("6. 상단 장소 검색·점주 주소 검색·지도 SDK 사전 예약 및 HTTP 400(-10) 보호", () => {
  const originalEnv = process.env;

  beforeEach(() => {
    process.env = { ...originalEnv };
    resetKakaoSdkStateForTesting();
    document.head.innerHTML = "";
    delete (window as any).kakao;
  });

  afterEach(() => {
    cleanup();
    process.env = originalEnv;
    resetKakaoSdkStateForTesting();
    delete (window as any).kakao;
    vi.restoreAllMocks();
  });

  it("상단 장소 검색은 호출 전 keywordCalls:1을 사전 예약하고, 차단 시 카카오 SDK를 호출하지 않는다", async () => {
    const keywordSearch = vi.fn((_q: string, cb: (data: any[], status: string) => void) => {
      cb(
        [
          {
            id: "k-place-1",
            place_name: "판교역 신분당선",
            road_address_name: "경기도 성남시 분당구 판교역로 160",
            category_group_name: "지하철역",
            x: "127.1112",
            y: "37.3947",
          },
        ],
        "OK"
      );
    });

    (window as any).kakao = {
      maps: {
        Map: vi.fn(),
        services: {
          Status: { OK: "OK", ZERO_RESULT: "ZERO_RESULT", ERROR: "ERROR" },
          Places: vi.fn(function (this: any) {
            return { keywordSearch };
          }),
        },
      },
    };

    const allowedReserve = vi.fn(async () => ({ allowed: true }));
    const results = await searchKakaoPlaces("판교역", {
      quotaReserveFn: allowedReserve,
    });
    expect(allowedReserve).toHaveBeenCalledWith(
      { kind: "search", keywordCalls: 1, addressCalls: 0 },
      undefined
    );
    expect(keywordSearch).toHaveBeenCalledTimes(1);
    expect(results).toHaveLength(1);
    expect(results[0].name).toBe("판교역 신분당선");

    const blockedReserve = vi.fn(async () => ({
      allowed: false,
      reason: "quota" as const,
      message: "서비스 무료 검색 한도에 도달해 공식 DB 화장실만 표시합니다.",
    }));

    await expect(
      searchKakaoPlaces("강남역", { quotaReserveFn: blockedReserve })
    ).rejects.toThrow(KakaoQuotaBlockedError);
    // 차단 후 추가 keywordSearch 호출 없음
    expect(keywordSearch).toHaveBeenCalledTimes(1);
  });

  it("점주 주소 검색은 addressCalls:1 사전 예약 후 지오코딩을 실행하고, fallback 장소 검색 시 keywordCalls:1을 추가 예약한다", async () => {
    const addressSearch = vi
      .fn()
      .mockImplementationOnce((_q: string, cb: (data: any[], status: string) => void) => {
        cb(
          [
            {
              road_address: {
                address_name: "경기도 수원시 팔달구 매산로 1",
                building_name: "수원역빌딩",
              },
              address: { address_name: "경기도 수원시 팔달구 매산로1가 18" },
              x: "127.0012",
              y: "37.2661",
            },
          ],
          "OK"
        );
      })
      .mockImplementationOnce((_q: string, cb: (data: any[], status: string) => void) => {
        cb([], "ZERO_RESULT");
      });

    const keywordSearch = vi.fn((_q: string, cb: (data: any[], status: string) => void) => {
      cb(
        [
          {
            id: "place-fallback-1",
            place_name: "판교역 프라자",
            road_address_name: "경기도 성남시 분당구 판교역로 150",
            address_name: "경기도 성남시 분당구 삼평동 660",
            x: "127.1105",
            y: "37.3951",
          },
        ],
        "OK"
      );
    });

    (window as any).kakao = {
      maps: {
        Map: vi.fn(),
        services: {
          Status: { OK: "OK", ZERO_RESULT: "ZERO_RESULT", ERROR: "ERROR" },
          Geocoder: vi.fn(function (this: any) {
            return { addressSearch };
          }),
          Places: vi.fn(function (this: any) {
            return { keywordSearch };
          }),
        },
      },
    };

    const reserveFn = vi.fn(async () => ({ allowed: true }));

    // 1) 도로명 지오코딩 성공: addressCalls:1만 차감
    const res1 = await searchKakaoAddresses("매산로 1", {
      quotaReserveFn: reserveFn,
    });
    expect(res1).toHaveLength(1);
    expect(reserveFn).toHaveBeenCalledTimes(1);
    expect(reserveFn).toHaveBeenNthCalledWith(
      1,
      { kind: "search", keywordCalls: 0, addressCalls: 1 },
      undefined
    );

    // 2) 지오코딩 ZERO_RESULT 후 장소 fallback: addressCalls:1 + keywordCalls:1 순차 예약
    const res2 = await searchKakaoAddresses("판교역 프라자", {
      quotaReserveFn: reserveFn,
    });
    expect(res2).toHaveLength(1);
    expect(res2[0].source).toBe("place");
    expect(reserveFn).toHaveBeenCalledTimes(3);
    expect(reserveFn).toHaveBeenNthCalledWith(
      2,
      { kind: "search", keywordCalls: 0, addressCalls: 1 },
      undefined
    );
    expect(reserveFn).toHaveBeenNthCalledWith(
      3,
      { kind: "search", keywordCalls: 1, addressCalls: 0 },
      undefined
    );

    // 3) 한도 초과 차단 시 geocoder 호출 안 함
    const callsBeforeBlock = addressSearch.mock.calls.length;
    await expect(
      searchKakaoAddresses("서울역", {
        quotaReserveFn: async () => ({
          allowed: false,
          reason: "rate_limit",
          message: "단시간 검색 요청이 많습니다.",
        }),
      })
    ).rejects.toThrow("단시간 검색 요청이 많습니다.");
    expect(addressSearch.mock.calls.length).toBe(callsBeforeBlock);
  });

  it("카카오 HTTP 400(code -10, RequestThrottled, API limit exceeded) 응답을 쿼터/제한 오류로 감지하고 쿨다운 보호한다", async () => {
    expect(
      isKakaoQuotaOrRateLimitError({
        status: 400,
        errorType: "RequestThrottled",
        code: -10,
        msg: "API limit has been exceeded.",
      })
    ).toBe(true);
    expect(
      isKakaoQuotaOrRateLimitError(
        new Error("Kakao HTTP 400 code:-10 RequestThrottled")
      )
    ).toBe(true);
    expect(isKakaoQuotaOrRateLimitError(new Error("normal network timeout"))).toBe(
      false
    );

    // places/address 어댑터 콜백이 에러 객체(-10)를 전달할 때도 KakaoQuotaBlockedError 변환
    (window as any).kakao = {
      maps: {
        Map: vi.fn(),
        services: {
          Status: { OK: "OK", ZERO_RESULT: "ZERO_RESULT", ERROR: "ERROR" },
          Places: vi.fn(function (this: any) {
            return {
              keywordSearch: (_q: string, cb: (d: any, s: string) => void) =>
                cb(
                  { status: 400, code: -10, msg: "API limit has been exceeded." },
                  "ERROR"
                ),
            };
          }),
          Geocoder: vi.fn(function (this: any) {
            return {
              addressSearch: (_q: string, cb: (d: any, s: string) => void) =>
                cb(
                  { status: 400, code: -10, msg: "API limit has been exceeded." },
                  "ERROR"
                ),
            };
          }),
        },
      },
    };

    await expect(
      searchKakaoPlaces("수원역", {
        quotaReserveFn: async () => ({ allowed: true }),
      })
    ).rejects.toThrow(KakaoQuotaBlockedError);
    await expect(
      searchKakaoAddresses("매산로 1", {
        quotaReserveFn: async () => ({ allowed: true }),
      })
    ).rejects.toThrow(KakaoQuotaBlockedError);

    // candidate-resolver 직접 검색 & 후보 검색 모두 HTTP 400 / -10에서 즉시 쿨다운 중단
    const session = createCandidateResolverSessionState();
    const directCursor = createDirectSearchViewportCursor();
    const directRes = await resolveDirectKakaoRestroomsInBounds({
      bounds: PANGYO_BOUNDS,
      officialRestrooms: [],
      sessionState: session,
      directCursor,
      directSearchFn: async () => {
        const err = new Error("API limit has been exceeded.") as Error & {
          status: number;
          code: number;
        };
        err.status = 400;
        err.code = -10;
        throw err;
      },
    });
    expect(directRes.rateLimited).toBe(true);
    expect(directRes.callsIssued).toBe(1);
    expect(session.rateLimited).toBe(true);
  });

  it("MapCanvas는 최초 SDK 스크립트 로드 전 map_sdk 쿼터를 확인하며, 차단 시 스크립트를 주입하지 않고 에러 배너를 표시한다", async () => {
    process.env.NEXT_PUBLIC_KAKAO_MAP_JS_KEY = "test-kakao-js-key";
    const reserveSpy = vi.fn(async () => ({
      allowed: false,
      reason: "quota" as const,
      message: "서비스 무료 지도 호출 한도에 도달했습니다.",
    }));

    render(<MapCanvas quotaReserveFn={reserveSpy} />);

    const banner = await screen.findByTestId("map-error-banner");
    expect(banner.textContent).toContain("서비스 무료 지도 호출 한도에 도달했습니다.");
    expect(reserveSpy).toHaveBeenCalledWith({
      kind: "map_sdk",
      keywordCalls: 0,
      addressCalls: 0,
      mapSdkCalls: 1,
    });
    expect(document.getElementById(KAKAO_SDK_SCRIPT_ID)).toBeNull();
  });

  it("MapDiscoveryClient는 상단 장소 검색 시 quotaReserveFn의 차단 메시지를 표시하고 기존 공식 화장실은 유지한다", async () => {
    const harness = createMockMapProvider(PANGYO_BOUNDS);
    vi.spyOn(globalThis, "fetch").mockImplementation(async (url: any) => {
      const s = String(url);
      if (s.includes("/api/v1/restrooms/search")) {
        return new Response(
          JSON.stringify({ ok: true, data: { items: [], total: 0 } }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ ok: true, data: { items: [], total: 0, limit: 100, offset: 0 } }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const quotaReserveFn = vi.fn(async () => ({
      allowed: false,
      reason: "quota" as const,
      message: "무료 검색 한도에 도달해 상단 카카오 장소 검색이 차단되었습니다.",
    }));

    render(
      <MapDiscoveryClient
        providerFactory={() => harness.provider}
        quotaReserveFn={quotaReserveFn}
      />
    );

    await waitFor(() => {
      expect(screen.getByTestId("map-search-input")).toBeTruthy();
    });

    // providerFactory 모드에서는 map_sdk 사전/사후 이중 차감 없음
    expect(quotaReserveFn).not.toHaveBeenCalled();

    fireEvent.change(screen.getByTestId("map-search-input"), {
      target: { value: "판교역" },
    });

    const errBox = await screen.findByTestId("place-search-error");
    expect(errBox.textContent).toContain(
      "무료 검색 한도에 도달해 상단 카카오 장소 검색이 차단되었습니다."
    );
    expect(quotaReserveFn).toHaveBeenCalledWith(
      { kind: "search", keywordCalls: 1, addressCalls: 0 },
      undefined
    );
  });
});
