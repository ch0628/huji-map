"use client";

import React, { useState } from "react";
import type { RestroomHour } from "@/lib/restrooms/types";
import type { RestroomHourInput } from "@/lib/restrooms/merchant-validation";

export type WeekdayMode = "unset" | "open" | "closed";

export interface WeekdayHourState {
  mode: WeekdayMode;
  opensAt: string;
  closesAt: string;
}

export const WEEKDAY_DISPLAY_ORDER: ReadonlyArray<{
  weekday: number;
  label: string;
  shortLabel: string;
}> = [
  { weekday: 1, label: "월요일", shortLabel: "월" },
  { weekday: 2, label: "화요일", shortLabel: "화" },
  { weekday: 3, label: "수요일", shortLabel: "수" },
  { weekday: 4, label: "목요일", shortLabel: "목" },
  { weekday: 5, label: "금요일", shortLabel: "금" },
  { weekday: 6, label: "토요일", shortLabel: "토" },
  { weekday: 0, label: "일요일", shortLabel: "일" },
];

const ALL_WEEKDAYS = [1, 2, 3, 4, 5, 6, 0] as const;
const WEEKDAY_GROUP = [1, 2, 3, 4, 5] as const;
const WEEKEND_GROUP = [6, 0] as const;

const START_HOUR_OPTIONS = Array.from({ length: 24 }, (_, i) =>
  String(i).padStart(2, "0")
);
const END_HOUR_OPTIONS = Array.from({ length: 25 }, (_, i) =>
  String(i).padStart(2, "0")
);
const MINUTE_OPTIONS = Array.from({ length: 60 }, (_, i) =>
  String(i).padStart(2, "0")
);

const DEFAULT_OPENS_AT = "09:00";
const DEFAULT_CLOSES_AT = "22:00";

function normalizeTimePart(
  raw: string | null | undefined,
  fallback: string,
  options?: { allow24?: boolean }
): string {
  if (!raw) return fallback;
  const match = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(raw.trim());
  if (!match) return fallback;
  const h = Number(match[1]);
  const m = Number(match[2]);
  if (!Number.isInteger(h) || !Number.isInteger(m) || m < 0 || m > 59) {
    return fallback;
  }
  if (h === 24 && m === 0 && options?.allow24) {
    return "24:00";
  }
  if (h < 0 || h > 23) {
    return fallback;
  }
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function buildInitialHoursMap(
  hoursList?: readonly Partial<RestroomHour>[]
): Record<number, WeekdayHourState> {
  const result: Record<number, WeekdayHourState> = {};
  for (let d = 0; d <= 6; d++) {
    result[d] = {
      mode: "unset",
      opensAt: DEFAULT_OPENS_AT,
      closesAt: DEFAULT_CLOSES_AT,
    };
  }
  if (!hoursList || hoursList.length === 0) {
    return result;
  }
  for (const h of hoursList) {
    if (typeof h.weekday !== "number" || h.weekday < 0 || h.weekday > 6) continue;
    if (h.is_closed) {
      result[h.weekday] = {
        mode: "closed",
        opensAt: DEFAULT_OPENS_AT,
        closesAt: DEFAULT_CLOSES_AT,
      };
    } else if (h.opens_at && h.closes_at) {
      result[h.weekday] = {
        mode: "open",
        opensAt: normalizeTimePart(h.opens_at, DEFAULT_OPENS_AT),
        closesAt: normalizeTimePart(h.closes_at, DEFAULT_CLOSES_AT, {
          allow24: true,
        }),
      };
    }
  }
  return result;
}

export function buildRestroomHoursPayload(
  hoursByDay: Readonly<Record<number, WeekdayHourState>>
): { hours: RestroomHourInput[]; error: string | null } {
  const result: RestroomHourInput[] = [];
  for (const { weekday, label } of WEEKDAY_DISPLAY_ORDER) {
    const state = hoursByDay[weekday];
    if (!state || state.mode === "unset") continue;
    if (state.mode === "closed") {
      result.push({
        weekday,
        is_closed: true,
        opens_at: null,
        closes_at: null,
      });
    } else {
      if (!state.opensAt || !state.closesAt) {
        return {
          hours: [],
          error: `${label} 운영시간의 시작·종료 시간을 모두 입력해 주세요.`,
        };
      }
      const opens = state.opensAt.slice(0, 5);
      const closes = state.closesAt.slice(0, 5);
      if (opens === closes) {
        return {
          hours: [],
          error: `${label}의 시작 시간과 종료 시간은 같을 수 없습니다.`,
        };
      }
      result.push({
        weekday,
        is_closed: false,
        opens_at: opens,
        closes_at: closes,
      });
    }
  }
  return { hours: result, error: null };
}

function splitTimeParts(
  value: string,
  allow24: boolean
): { hour: string; minute: string } {
  const normalized = normalizeTimePart(value, allow24 ? DEFAULT_CLOSES_AT : DEFAULT_OPENS_AT, {
    allow24,
  });
  const [hour, minute] = normalized.split(":");
  return { hour, minute };
}

function sameWeekdaySet(
  selected: readonly number[],
  target: readonly number[]
): boolean {
  if (selected.length !== target.length) return false;
  const set = new Set(selected);
  return target.every((d) => set.has(d));
}

function formatAppliedDaysLabel(selected: readonly number[]): string {
  if (sameWeekdaySet(selected, ALL_WEEKDAYS)) return "전체 요일";
  if (sameWeekdaySet(selected, WEEKDAY_GROUP)) return "평일(월~금)";
  if (sameWeekdaySet(selected, WEEKEND_GROUP)) return "주말(토·일)";
  const selectedSet = new Set(selected);
  const matched = WEEKDAY_DISPLAY_ORDER.filter((d) => selectedSet.has(d.weekday));
  if (matched.length === 1) return matched[0].label;
  return matched.map((d) => d.shortLabel).join("·");
}

interface Time24SelectProps {
  readonly id: string;
  readonly wrapperTestId: string;
  readonly hourTestId: string;
  readonly minuteTestId: string;
  readonly ariaLabelBase: string;
  readonly value: string;
  readonly allow24?: boolean;
  readonly onChange: (nextHHMM: string) => void;
}

function Time24Select({
  id,
  wrapperTestId,
  hourTestId,
  minuteTestId,
  ariaLabelBase,
  value,
  allow24 = false,
  onChange,
}: Time24SelectProps) {
  const { hour, minute } = splitTimeParts(value, allow24);
  const is24Hour = allow24 && hour === "24";
  const hourOptions = allow24 ? END_HOUR_OPTIONS : START_HOUR_OPTIONS;

  return (
    <div
      data-testid={wrapperTestId}
      className="mt-0.5 flex min-h-[40px] w-full min-w-0 items-center rounded-lg border border-slate-300 bg-white px-1.5 py-1 text-xs text-slate-900 focus-within:border-blue-500 focus-within:ring-1 focus-within:ring-blue-500/30"
    >
      <select
        id={id}
        aria-label={`${ariaLabelBase} 시`}
        data-testid={hourTestId}
        value={hour}
        onChange={(e) => {
          const nextHour = e.target.value;
          const nextMinute = nextHour === "24" ? "00" : minute;
          onChange(`${nextHour}:${nextMinute}`);
        }}
        className="min-w-0 flex-1 bg-transparent py-0.5 text-center text-xs font-semibold tabular-nums text-slate-900 focus:outline-none"
      >
        {hourOptions.map((h) => (
          <option key={h} value={h}>
            {h}
          </option>
        ))}
      </select>
      <span
        aria-hidden="true"
        className="shrink-0 px-0.5 text-xs font-bold text-slate-400"
      >
        :
      </span>
      <select
        aria-label={`${ariaLabelBase} 분`}
        data-testid={minuteTestId}
        value={is24Hour ? "00" : minute}
        disabled={is24Hour}
        onChange={(e) => {
          onChange(`${hour}:${e.target.value}`);
        }}
        className="min-w-0 flex-1 bg-transparent py-0.5 text-center text-xs font-semibold tabular-nums text-slate-900 focus:outline-none disabled:cursor-not-allowed disabled:text-slate-400"
      >
        {(is24Hour ? ["00"] : MINUTE_OPTIONS).map((m) => (
          <option key={m} value={m}>
            {m}
          </option>
        ))}
      </select>
    </div>
  );
}

type BulkApplyMode = "open" | "all_day" | "closed";

export interface OperatingHoursEditorProps {
  readonly hoursByDay: Readonly<Record<number, WeekdayHourState>>;
  readonly onChange: React.Dispatch<
    React.SetStateAction<Record<number, WeekdayHourState>>
  >;
  readonly error?: string;
  readonly onClearError?: () => void;
}

export default function OperatingHoursEditor({
  hoursByDay,
  onChange,
  error,
  onClearError,
}: OperatingHoursEditorProps) {
  const [bulkSelectedDays, setBulkSelectedDays] = useState<number[]>([
    ...ALL_WEEKDAYS,
  ]);
  const [bulkMode, setBulkMode] = useState<BulkApplyMode>("open");
  const [bulkOpensAt, setBulkOpensAt] = useState<string>(DEFAULT_OPENS_AT);
  const [bulkClosesAt, setBulkClosesAt] = useState<string>(DEFAULT_CLOSES_AT);
  const [bulkError, setBulkError] = useState<string | null>(null);
  const [bulkFeedback, setBulkFeedback] = useState<string | null>(null);

  const updateDayHours = (
    weekday: number,
    patch: Partial<WeekdayHourState>
  ) => {
    onClearError?.();
    onChange((prev) => ({
      ...prev,
      [weekday]: { ...prev[weekday], ...patch },
    }));
  };

  const clearAllHours = () => {
    onClearError?.();
    setBulkError(null);
    setBulkFeedback(null);
    onChange(buildInitialHoursMap([]));
  };

  const selectDayGroup = (days: readonly number[]) => {
    setBulkSelectedDays([...days]);
    setBulkError(null);
    setBulkFeedback(null);
  };

  const toggleBulkDay = (weekday: number) => {
    setBulkError(null);
    setBulkFeedback(null);
    setBulkSelectedDays((prev) =>
      prev.includes(weekday)
        ? prev.filter((d) => d !== weekday)
        : ALL_WEEKDAYS.filter((d) => d === weekday || prev.includes(d))
    );
  };

  const handleBulkApply = () => {
    if (bulkSelectedDays.length === 0) {
      setBulkError("적용할 요일을 1개 이상 선택해 주세요.");
      setBulkFeedback(null);
      return;
    }

    if (bulkMode === "open" && bulkOpensAt === bulkClosesAt) {
      setBulkError("시작 시간과 종료 시간은 같을 수 없습니다.");
      setBulkFeedback(null);
      return;
    }

    const nextPatch: WeekdayHourState =
      bulkMode === "closed"
        ? {
            mode: "closed",
            opensAt: DEFAULT_OPENS_AT,
            closesAt: DEFAULT_CLOSES_AT,
          }
        : bulkMode === "all_day"
          ? {
              mode: "open",
              opensAt: "00:00",
              closesAt: "24:00",
            }
          : {
              mode: "open",
              opensAt: bulkOpensAt,
              closesAt: bulkClosesAt,
            };

    onClearError?.();
    onChange((prev) => {
      const next = { ...prev };
      for (const weekday of bulkSelectedDays) {
        next[weekday] = { ...nextPatch };
      }
      return next;
    });

    const daysLabel = formatAppliedDaysLabel(bulkSelectedDays);
    const valueLabel =
      bulkMode === "closed"
        ? "휴무"
        : bulkMode === "all_day"
          ? "24시간 운영 (00:00 ~ 24:00)"
          : `${bulkOpensAt} ~ ${
              bulkClosesAt !== "24:00" && bulkClosesAt < bulkOpensAt
                ? "익일 "
                : ""
            }${bulkClosesAt}`;

    setBulkError(null);
    setBulkFeedback(`${daysLabel}에 ${valueLabel} 적용 완료`);
  };

  const isAllSelected = sameWeekdaySet(bulkSelectedDays, ALL_WEEKDAYS);
  const isWeekdaysSelected = sameWeekdaySet(bulkSelectedDays, WEEKDAY_GROUP);
  const isWeekendSelected = sameWeekdaySet(bulkSelectedDays, WEEKEND_GROUP);
  const bulkCrossesMidnight =
    bulkMode === "open" &&
    bulkClosesAt !== "24:00" &&
    bulkClosesAt < bulkOpensAt;

  return (
    <div className="space-y-3 pt-2">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs font-semibold text-slate-700">
          운영시간 설정 (선택 · 24시간제)
        </p>
        <button
          type="button"
          onClick={clearAllHours}
          data-testid="hours-preset-clear"
          className="min-h-[34px] rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-50"
        >
          전체 미설정
        </button>
      </div>

      {/* 요일별 운영시간 일괄 적용 */}
      <div
        data-testid="hours-bulk-apply-panel"
        className="space-y-2.5 rounded-xl border border-slate-200 bg-slate-50/80 p-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-[11px] font-bold text-slate-800">
            여러 요일 일괄 적용
          </span>
          <div className="flex flex-wrap gap-1">
            <button
              type="button"
              onClick={() => selectDayGroup(ALL_WEEKDAYS)}
              data-testid="bulk-days-all"
              aria-pressed={isAllSelected}
              className={`min-h-[30px] rounded-md border px-2 py-0.5 text-[11px] font-semibold transition ${
                isAllSelected
                  ? "border-blue-500 bg-blue-50 text-blue-700"
                  : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
              }`}
            >
              전체 요일
            </button>
            <button
              type="button"
              onClick={() => selectDayGroup(WEEKDAY_GROUP)}
              data-testid="bulk-days-weekdays"
              aria-pressed={isWeekdaysSelected}
              className={`min-h-[30px] rounded-md border px-2 py-0.5 text-[11px] font-semibold transition ${
                isWeekdaysSelected
                  ? "border-blue-500 bg-blue-50 text-blue-700"
                  : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
              }`}
            >
              평일
            </button>
            <button
              type="button"
              onClick={() => selectDayGroup(WEEKEND_GROUP)}
              data-testid="bulk-days-weekend"
              aria-pressed={isWeekendSelected}
              className={`min-h-[30px] rounded-md border px-2 py-0.5 text-[11px] font-semibold transition ${
                isWeekendSelected
                  ? "border-blue-500 bg-blue-50 text-blue-700"
                  : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50"
              }`}
            >
              주말
            </button>
          </div>
        </div>

        {/* 개별 요일 토글 칩 */}
        <div
          role="group"
          aria-label="일괄 적용할 요일 선택"
          className="grid grid-cols-7 gap-1"
        >
          {WEEKDAY_DISPLAY_ORDER.map(({ weekday, label, shortLabel }) => {
            const selected = bulkSelectedDays.includes(weekday);
            return (
              <button
                key={weekday}
                type="button"
                aria-label={`${label} 일괄 적용 선택`}
                aria-pressed={selected}
                data-testid={`bulk-day-${weekday}`}
                onClick={() => toggleBulkDay(weekday)}
                className={`min-h-[36px] rounded-lg border text-xs font-bold transition ${
                  selected
                    ? "border-blue-600 bg-blue-600 text-white shadow-xs"
                    : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                }`}
              >
                {shortLabel}
              </button>
            );
          })}
        </div>

        {/* 일괄 적용 모드 선택 */}
        <div className="grid grid-cols-3 gap-1.5">
          <button
            type="button"
            data-testid="bulk-mode-open"
            aria-pressed={bulkMode === "open"}
            onClick={() => {
              setBulkMode("open");
              setBulkError(null);
              setBulkFeedback(null);
            }}
            className={`min-h-[36px] rounded-lg border px-2 py-1 text-[11px] font-semibold transition ${
              bulkMode === "open"
                ? "border-blue-600 bg-blue-50 text-blue-800"
                : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            }`}
          >
            시간 지정
          </button>
          <button
            type="button"
            data-testid="bulk-mode-24h"
            aria-pressed={bulkMode === "all_day"}
            onClick={() => {
              setBulkMode("all_day");
              setBulkError(null);
              setBulkFeedback(null);
            }}
            className={`min-h-[36px] rounded-lg border px-2 py-1 text-[11px] font-semibold transition ${
              bulkMode === "all_day"
                ? "border-blue-600 bg-blue-50 text-blue-800"
                : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            }`}
          >
            24시간 운영
          </button>
          <button
            type="button"
            data-testid="bulk-mode-closed"
            aria-pressed={bulkMode === "closed"}
            onClick={() => {
              setBulkMode("closed");
              setBulkError(null);
              setBulkFeedback(null);
            }}
            className={`min-h-[36px] rounded-lg border px-2 py-1 text-[11px] font-semibold transition ${
              bulkMode === "closed"
                ? "border-blue-600 bg-blue-50 text-blue-800"
                : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
            }`}
          >
            휴무
          </button>
        </div>

        {bulkMode === "open" && (
          <div className="grid grid-cols-2 gap-2">
            <div className="min-w-0">
              <label
                htmlFor="bulk-hour-opens"
                className="block text-[10px] font-medium text-slate-500"
              >
                시작 (00:00~23:59)
              </label>
              <Time24Select
                id="bulk-hour-opens"
                wrapperTestId="bulk-hour-opens"
                hourTestId="bulk-hour-opens-hour"
                minuteTestId="bulk-hour-opens-minute"
                ariaLabelBase="일괄 적용 시작"
                value={bulkOpensAt}
                allow24={false}
                onChange={(nextVal) => {
                  setBulkOpensAt(nextVal);
                  setBulkError(null);
                  setBulkFeedback(null);
                }}
              />
            </div>
            <div className="min-w-0">
              <label
                htmlFor="bulk-hour-closes"
                className="block text-[10px] font-medium text-slate-500"
              >
                종료 (00:00~24:00)
              </label>
              <Time24Select
                id="bulk-hour-closes"
                wrapperTestId="bulk-hour-closes"
                hourTestId="bulk-hour-closes-hour"
                minuteTestId="bulk-hour-closes-minute"
                ariaLabelBase="일괄 적용 종료"
                value={bulkClosesAt}
                allow24={true}
                onChange={(nextVal) => {
                  setBulkClosesAt(nextVal);
                  setBulkError(null);
                  setBulkFeedback(null);
                }}
              />
            </div>
            {bulkCrossesMidnight && (
              <p className="col-span-2 text-[10px] font-medium text-indigo-700">
                🌙 종료 시간이 시작 시간보다 빨라 익일({bulkClosesAt}) 종료로 적용됩니다.
              </p>
            )}
          </div>
        )}

        {bulkMode === "all_day" && (
          <p className="rounded-lg bg-emerald-50 px-2.5 py-1.5 text-[11px] font-medium text-emerald-800">
            🕒 선택한 요일을 24시간 운영(00:00 ~ 24:00)으로 일괄 적용합니다.
          </p>
        )}

        {bulkMode === "closed" && (
          <p className="rounded-lg bg-slate-100 px-2.5 py-1.5 text-[11px] font-medium text-slate-700">
            선택한 요일을 휴무로 일괄 적용합니다.
          </p>
        )}

        {bulkError && (
          <p
            role="alert"
            data-testid="hours-bulk-error"
            className="text-[11px] font-semibold text-rose-600"
          >
            ⚠️ {bulkError}
          </p>
        )}

        <button
          type="button"
          onClick={handleBulkApply}
          data-testid="bulk-apply-button"
          className="min-h-[40px] w-full rounded-lg border border-blue-600 bg-blue-50 px-3 py-1.5 text-xs font-bold text-blue-800 transition hover:bg-blue-100"
        >
          선택 요일에 일괄 적용
        </button>

        {bulkFeedback && (
          <p
            role="status"
            data-testid="hours-bulk-feedback"
            className="text-[11px] font-semibold text-emerald-700 break-keep"
          >
            ✓ {bulkFeedback} (아래에서 요일별 개별 수정 가능)
          </p>
        )}
      </div>

      {error && (
        <p
          role="alert"
          data-testid="hours-validation-error"
          className="text-xs font-semibold text-rose-600"
        >
          ⚠️ {error}
        </p>
      )}

      {/* 요일별 개별 운영시간 입력 (기존 구조 유지) */}
      <div className="space-y-2">
        {WEEKDAY_DISPLAY_ORDER.map(({ weekday, label }) => {
          const state = hoursByDay[weekday] || {
            mode: "unset",
            opensAt: DEFAULT_OPENS_AT,
            closesAt: DEFAULT_CLOSES_AT,
          };
          const is24Hours =
            state.mode === "open" &&
            state.opensAt === "00:00" &&
            state.closesAt === "24:00";
          const hasEqualTimes =
            state.mode === "open" &&
            Boolean(state.opensAt) &&
            Boolean(state.closesAt) &&
            state.opensAt.slice(0, 5) === state.closesAt.slice(0, 5);
          const crossesMidnight =
            state.mode === "open" &&
            Boolean(state.opensAt) &&
            Boolean(state.closesAt) &&
            state.closesAt !== "24:00" &&
            state.closesAt < state.opensAt;

          return (
            <div
              key={weekday}
              data-testid={`hour-row-${weekday}`}
              className="flex flex-col gap-2 rounded-xl border border-slate-200 bg-slate-50/70 p-2.5"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-slate-800">
                  {label}
                </span>
                <div className="flex items-center gap-1.5">
                  {state.mode === "open" && (
                    <button
                      type="button"
                      data-testid={`hour-24h-${weekday}`}
                      aria-pressed={is24Hours}
                      onClick={() =>
                        updateDayHours(
                          weekday,
                          is24Hours
                            ? {
                                opensAt: DEFAULT_OPENS_AT,
                                closesAt: DEFAULT_CLOSES_AT,
                              }
                            : {
                                opensAt: "00:00",
                                closesAt: "24:00",
                              }
                        )
                      }
                      className={`min-h-[36px] rounded-lg border px-2 py-1 text-[11px] font-semibold transition ${
                        is24Hours
                          ? "border-emerald-600 bg-emerald-50 text-emerald-800"
                          : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                      }`}
                    >
                      24시간
                    </button>
                  )}
                  <select
                    aria-label={`${label} 운영 상태`}
                    data-testid={`hour-mode-${weekday}`}
                    value={state.mode}
                    onChange={(e) =>
                      updateDayHours(weekday, {
                        mode: e.target.value as WeekdayMode,
                      })
                    }
                    className="min-h-[36px] rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-800 focus:border-blue-500 focus:outline-none"
                  >
                    <option value="unset">미설정</option>
                    <option value="open">운영시간 입력</option>
                    <option value="closed">휴무</option>
                  </select>
                </div>
              </div>

              {state.mode === "open" && (
                <div className="grid grid-cols-2 gap-2">
                  <div className="min-w-0">
                    <label
                      htmlFor={`hour-opens-${weekday}`}
                      className="block text-[10px] font-medium text-slate-500"
                    >
                      시작
                    </label>
                    <Time24Select
                      id={`hour-opens-${weekday}`}
                      wrapperTestId={`hour-opens-${weekday}`}
                      hourTestId={`hour-opens-hour-${weekday}`}
                      minuteTestId={`hour-opens-minute-${weekday}`}
                      ariaLabelBase={`${label} 시작`}
                      value={state.opensAt}
                      allow24={false}
                      onChange={(nextVal) =>
                        updateDayHours(weekday, { opensAt: nextVal })
                      }
                    />
                  </div>
                  <div className="min-w-0">
                    <label
                      htmlFor={`hour-closes-${weekday}`}
                      className="block text-[10px] font-medium text-slate-500"
                    >
                      종료
                    </label>
                    <Time24Select
                      id={`hour-closes-${weekday}`}
                      wrapperTestId={`hour-closes-${weekday}`}
                      hourTestId={`hour-closes-hour-${weekday}`}
                      minuteTestId={`hour-closes-minute-${weekday}`}
                      ariaLabelBase={`${label} 종료`}
                      value={state.closesAt}
                      allow24={true}
                      onChange={(nextVal) =>
                        updateDayHours(weekday, { closesAt: nextVal })
                      }
                    />
                  </div>
                  {hasEqualTimes && (
                    <p className="col-span-2 text-[10px] font-medium text-rose-600">
                      ⚠️ 시작 시간과 종료 시간은 같을 수 없습니다.
                    </p>
                  )}
                  {is24Hours && (
                    <p className="col-span-2 text-[10px] font-medium text-emerald-700">
                      🕒 24시간 운영(00:00 ~ 24:00)으로 저장됩니다.
                    </p>
                  )}
                  {crossesMidnight && (
                    <p className="col-span-2 text-[10px] font-medium text-indigo-700">
                      🌙 종료 시간이 시작 시간보다 빨라 익일({state.closesAt}) 종료로 저장됩니다.
                    </p>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
