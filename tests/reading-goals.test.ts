import { describe, expect, it } from "vitest";
import { goalOnDate, goalProgress, goalStatus, parseGoalMinutes, readingDuration, readingGoalWeek } from "../src/data/reading-goals";
import { summarizeLocalReadingStats } from "../src/data/local-reading-stats";
import { ZH_CN_UI_CATALOG } from "../src/i18n/locales/zh-cn";

const zh = (key: string, ...values: unknown[]) => ((ZH_CN_UI_CATALOG as Record<string, string>)[key] || key)
  .replace(/\{(\d+)\}/g, (_, i) => String(values[Number(i)]));
const tue = new Date(2026, 11, 1, 12), mon = "2026-11-30", today = "2026-12-01";
const targets = [{ date: mon, minutes: 30 }];

describe("dated reading goals", () => {
  it.each(["", " ", "0", "1441", "-30", "+30", "30.0", "30.8", "3e1", "3 0", "0x1e", "30分钟"])("rejects %j without clamping", raw => {
    expect(parseGoalMinutes(raw)).toBeNull();
  });
  it.each([["1", 1], [" 0030 ", 30], ["1440", 1440]] as const)("parses %j", (raw, value) => expect(parseGoalMinutes(raw)).toBe(value));
  it.each([
    [0, "0 分钟", "还差 30 分钟"], [1, "不足 1 分钟", "还差 30 分钟"], [59, "不足 1 分钟", "还差 30 分钟"],
    [60, "1 分钟", "还差 29 分钟"], [1799, "29 分钟", "还差不足 1 分钟"],
    [1800, "30 分钟", "今日已达标"], [2520, "42 分钟", "今日已达标"],
  ] as const)("derives display and progress from %i raw seconds", (s, display, status) => {
    const result = goalProgress(s, 30);
    expect(result.fraction).toBe(Math.min(1, s / 1800)); expect(result.reached).toBe(s >= 1800);
    expect(readingDuration(s, zh)).toBe(display); expect(goalStatus(result.remaining, zh)).toBe(status);
  });
  it("uses all confirmed seconds, not the rounded displays, and excludes future buckets", () => {
    const summary = summarizeLocalReadingStats({ [mon]: 40, [today]: 40, "2026-12-02": 9000 }, tue);
    const week = readingGoalWeek(summary, targets);
    expect(week.weekSeconds).toBe(80); expect(readingDuration(week.weekSeconds, zh)).toBe("1 分钟"); expect(week.reachedDays).toBe(0);
    expect(week.days.slice(2).every(day => day.progress === null && day.seconds === null)).toBe(true);
  });
  it("changes today's assessment without changing past thresholds, unknown history or duration", () => {
    const summary = summarizeLocalReadingStats({ [mon]: 2040, [today]: 1560 }, tue);
    const known = readingGoalWeek(summary, targets);
    expect(known.reachedDays).toBe(1); expect(readingDuration(known.weekSeconds, zh)).toBe("1 小时");
    expect(goalStatus(known.days[1].progress!.remaining, zh)).toBe("还差 4 分钟");
    for (const minutes of [20, 45]) {
      const changed = readingGoalWeek(summary, [...targets, { date: today, minutes }]);
      expect(changed.weekSeconds).toBe(3600); expect(changed.days[0]).toEqual(known.days[0]);
      expect(changed.reachedDays).toBe(minutes === 20 ? 2 : 1);
      expect(goalStatus(changed.days[1].progress!.remaining, zh)).toBe(minutes === 20 ? "今日已达标" : "还差 19 分钟");
    }
    const legacy = readingGoalWeek(summary, [{ date: today, minutes: 30 }]);
    expect(legacy.days[0]).toMatchObject({ seconds: 2040, minutes: null, progress: null });
    expect(legacy.reachedDays).toBe(0); expect(legacy.weekSeconds).toBe(3600);
    expect(goalOnDate(targets, "2026-11-29")).toBeNull();
    const over = readingGoalWeek(summarizeLocalReadingStats({ [mon]: 2040, [today]: 2520 }, tue), targets);
    expect(over.reachedDays).toBe(2); expect(readingDuration(over.weekSeconds, zh)).toBe("1 小时 16 分钟");
  });
});
