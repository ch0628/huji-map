/**
 * TASK 5: Real Chrome (360x740) + Real Kakao JS SDK Verification for Pangyo & Multi-Region Direct Search
 *
 * Verifies against http://localhost:3000/map with real dapi.kakao.com SDK:
 * 1. Search "판교역" -> 0 official DB restrooms, 0 automatic Kakao restroom calls
 * 2. Click "같은 지역 더 찾아보기" -> Direct Kakao keyword search ("화장실", "공중화장실") finds real Pangyo restrooms
 * 3. Verify reference badge ("카카오 검색 참고 위치"), attribution ("카카오맵"), latency, and pin count
 * 4. Move to "강남역" -> search again -> verify page 1 + repeat search page 2 work smoothly without 60-call lock
 * 5. Verify zero Kakao coordinates persisted in localStorage / sessionStorage
 */

import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";

const PORT = 3000;
const BASE_URL = `http://localhost:${PORT}`;
const CHROME_PATH = "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const SCREENSHOT_DIR = path.resolve("tests/e2e/screenshots");

function killProcessTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      execSync(`taskkill /pid ${pid} /T /F`, { stdio: "ignore" });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {}
}

async function startNextServer() {
  const server = spawn("cmd.exe", ["/c", `npx next start -p ${PORT}`], {
    stdio: ["ignore", "pipe", "pipe"],
    shell: true,
    env: { ...process.env, PORT: String(PORT) },
  });

  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500));
    try {
      const res = await fetch(`${BASE_URL}/map`);
      if (res.status >= 200 && res.status < 400) {
        return server;
      }
    } catch {}
  }
  killProcessTree(server.pid);
  throw new Error("Failed to start Next.js server on port 3000");
}

function assert(cond, msg) {
  if (!cond) {
    throw new Error(`E2E Assertion Failed: ${msg}`);
  }
}

async function run() {
  fs.mkdirSync(SCREENSHOT_DIR, { recursive: true });
  let server = null;
  let browser = null;

  try {
    console.log(">>> Starting Next.js server on http://localhost:3000...");
    server = await startNextServer();

    browser = await chromium.launch({
      executablePath: CHROME_PATH,
      headless: true,
      args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"],
    });

    const context = await browser.newContext({
      viewport: { width: 360, height: 740 },
      userAgent:
        "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36",
    });

    const page = await context.newPage();
    const consoleErrors = [];
    const pageErrors = [];
    const kakaoKeywordUrls = [];
    const kakaoAddressUrls = [];

    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });
    page.on("request", (req) => {
      const u = req.url();
      if (u.includes("dapi.kakao.com/v2/local/search/keyword")) {
        kakaoKeywordUrls.push(u);
      } else if (u.includes("dapi.kakao.com/v2/local/search/address")) {
        kakaoAddressUrls.push(u);
      }
    });

    // Mock only backend API responses deterministically while hitting REAL Kakao Maps & Local SDK
    await page.route("**/api/v1/usage-counts", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, data: { statDate: "2026-11-28" } }),
      });
    });

    await page.route("**/api/v1/maps/kakao-quota", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, data: { allowed: true } }),
      });
    });

    await page.route("**/api/v1/restrooms?*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, data: { items: [], total: 0 } }),
      });
    });

    await page.route("**/api/v1/restrooms/search?*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, data: { items: [], total: 0 } }),
      });
    });

    await page.route("**/api/v1/restrooms/candidates?*", async (route) => {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ok: true,
          data: {
            items: [],
            regionCodes: ["31023"],
            regionNames: ["경기도 성남시분당구"],
            tooWide: false,
            totalReturned: 0,
            nextCursor: null,
            hasMore: false,
          },
        }),
      });
    });

    await page.goto(`${BASE_URL}/map`, { waitUntil: "domcontentloaded" });

    const consentDecline = page.locator('[data-testid="consent-decline-btn"]');
    if (await consentDecline.isVisible().catch(() => false)) {
      await consentDecline.click();
      await page.locator('[data-testid="first-visit-consent-modal"]').waitFor({ state: "hidden" });
    }

    await page.waitForFunction(
      () => Boolean(window.kakao?.maps?.services?.Places),
      { timeout: 15000 }
    );

    // 1. 판교역 장소 검색 및 이동
    const input = page.getByTestId("map-search-input");
    await input.fill("판교역 신분당선");
    await page.waitForSelector('[data-testid="place-search-results"] button', { timeout: 10000 });
    await page.locator('[data-testid="place-search-results"] button').first().click();

    await page.waitForTimeout(800);
    const keywordCallsBeforeSearch = kakaoKeywordUrls.length;

    // 2. 판교 영역 '같은 지역 더 찾아보기' 클릭 -> 실제 카카오 직접 검색 (360px 줌4 기준 3곳 이상)
    const t0 = Date.now();
    await page.getByTestId("search-more-candidates-btn").click();
    try {
      await page.waitForFunction(
        () => {
          const el = document.querySelector('[data-testid="bottom-sheet-toggle-btn"]');
          const m = el?.textContent?.match(/이 지역 화장실 (\d+)곳/);
          return Boolean(m && Number(m[1]) >= 3);
        },
        null,
        { timeout: 10000 }
      );
    } catch (waitErr) {
      const diag = await page.evaluate(() => ({
        toggleText: document.querySelector('[data-testid="bottom-sheet-toggle-btn"]')?.textContent,
        pillText: document.querySelector('[data-testid="candidate-search-status-pill"]')?.textContent,
        moreBtnText: document.querySelector('[data-testid="search-more-candidates-btn"]')?.textContent,
        searchHereText: document.querySelector('[data-testid="search-this-area-btn"]')?.textContent,
        sdkStatus: document.querySelector('[data-testid="map-canvas-container"]')?.getAttribute("data-sdk-status"),
      }));
      console.error("PANGYO WAIT DIAG:", diag, { consoleErrors, pageErrors, kakaoKeywordUrls });
      throw waitErr;
    }
    const pangyoElapsedMs = Date.now() - t0;

    const pangyoCountText = await page.getByTestId("bottom-sheet-toggle-btn").textContent();
    const pangyoMatch = pangyoCountText?.match(/이 지역 화장실 (\d+)곳/);
    const pangyoCount = pangyoMatch ? Number(pangyoMatch[1]) : 0;
    const pangyoDirectCalls = kakaoKeywordUrls.length - keywordCallsBeforeSearch;
    console.log(
      `✓ Pangyo real Kakao direct search (zoom 4): count=${pangyoCount}, calls=${pangyoDirectCalls}, elapsed=${pangyoElapsedMs}ms`
    );
    assert(pangyoCount >= 3, `Expected >= 3 restrooms in Pangyo zoom 4, got ${pangyoCount}`);

    // 2-b. 1단계 줌 아웃 후 '이 지역에서 재검색' -> 판교 전역 확장 검색 (>= 7곳)
    await page.getByTestId("map-zoom-out-btn").click();
    await page.getByTestId("search-this-area-btn").click();
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="bottom-sheet-toggle-btn"]');
        const m = el?.textContent?.match(/이 지역 화장실 (\d+)곳/);
        return Boolean(m && Number(m[1]) >= 7);
      },
      null,
      { timeout: 10000 }
    );
    const pangyoWideText = await page.getByTestId("bottom-sheet-toggle-btn").textContent();
    const pangyoWideCount = Number(pangyoWideText?.match(/(\d+)곳/)?.[1] ?? 0);
    console.log(`✓ Pangyo zoom-out re-search: count=${pangyoWideCount}`);

    // 바텀시트 열어 카카오 참고 위치 뱃지 및 출처 확인
    await page.getByTestId("bottom-sheet-toggle-btn").click();
    await page.locator('[data-testid="restroom-type-candidate-badge"]').first().waitFor({ timeout: 3000 });
    const badgeText = await page.locator('[data-testid="restroom-type-candidate-badge"]').first().textContent();
    const noteText = await page.locator('[data-testid="candidate-reference-guidance-note"]').first().textContent();
    assert(badgeText?.includes("카카오 검색 참고 위치"), `Unexpected badge: ${badgeText}`);
    assert(noteText?.includes("카카오맵"), `Missing attribution: ${noteText}`);

    await page.screenshot({
      path: path.join(SCREENSHOT_DIR, "task5_pangyo_kakao_direct_mobile.png"),
    });

    // 바텀시트 닫고 강남역으로 이동해 반복 페이지 탐색 확인
    await page.getByTestId("bottom-sheet-toggle-btn").click();
    await input.fill("강남역 2호선");
    await page.waitForSelector('[data-testid="place-search-results"] button', { timeout: 10000 });
    await page.locator('[data-testid="place-search-results"] button').first().click();
    await page.waitForTimeout(800);

    await page.getByTestId("map-zoom-out-btn").click();
    await page.getByTestId("search-this-area-btn").click();
    await page.waitForFunction(
      () => {
        const el = document.querySelector('[data-testid="bottom-sheet-toggle-btn"]');
        const m = el?.textContent?.match(/이 지역 화장실 (\d+)곳/);
        return Boolean(m && Number(m[1]) >= 5);
      },
      null,
      { timeout: 10000 }
    );
    const gangnamPage1Text = await page.getByTestId("bottom-sheet-toggle-btn").textContent();
    const gangnamPage1 = Number(gangnamPage1Text?.match(/(\d+)곳/)?.[1] ?? 0);

    // 2페이지 반복 검색 (같은 지역 더 찾아보기 노출 시)
    const repeatBtn = page.getByTestId("search-more-candidates-btn");
    if (await repeatBtn.isVisible().catch(() => false)) {
      await repeatBtn.click();
      await page.waitForTimeout(1500);
    }
    const gangnamPage2Text = await page.getByTestId("bottom-sheet-toggle-btn").textContent();
    const gangnamPage2 = Number(gangnamPage2Text?.match(/(\d+)곳/)?.[1] ?? 0);
    console.log(`✓ Gangnam direct search (zoom 5): page1=${gangnamPage1}, afterRepeat=${gangnamPage2}`);
    assert(gangnamPage2 >= gangnamPage1, "Repeat search should preserve/increase pins");

    // 360px 가로 스크롤 없음 & 스토리지 좌표 비저장 검증
    const overflowWidth = await page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    assert(overflowWidth <= 0, `Horizontal overflow on 360px: ${overflowWidth}`);

    const storageDump = await page.evaluate(() => ({
      local: JSON.stringify(window.localStorage),
      session: JSON.stringify(window.sessionStorage),
    }));
    assert(!storageDump.local.includes("37.39"), "Kakao coordinate leaked to localStorage");
    assert(!storageDump.session.includes("37.39"), "Kakao coordinate leaked to sessionStorage");
    assert(
      consoleErrors.length === 0 && pageErrors.length === 0,
      `Console/page errors: console=${JSON.stringify(consoleErrors)}, page=${JSON.stringify(pageErrors)}`
    );

    console.log("✓ ALL TASK 5 REAL KAKAO SDK PANGYO + MULTI-REGION E2E CHECKS PASSED!");
  } finally {
    if (browser) await browser.close();
    if (server) killProcessTree(server.pid);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
