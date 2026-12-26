// reading-goals.ts
import type { LocalReadingWeekSummary } from './local-reading-stats';

export type GoalChange = { date: string; minutes: number };

export function isGoalMinutes(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= 1 &&
    value <= 1440
  );
}

export function parseGoalMinutes(input: string): number | null {
  const trimmed = input.trim();
  if (!/^[0-9]+$/.test(trimmed)) return null;

  const minutes = Number(trimmed);
  return isGoalMinutes(minutes) ? minutes : null;
}

export function goalOnDate(
  changes: readonly GoalChange[],
  date: string,
): number | null {
  let goal: number | null = null;
  for (const change of changes) {
    if (change.date <= date) goal = change.minutes;
  }
  return goal;
}

export function goalProgress(seconds: number, minutes: number) {
  const targetSeconds = minutes * 60;
  return {
    reached: seconds >= targetSeconds,
    fraction: Math.min(seconds / targetSeconds, 1),
    remaining: Math.max(targetSeconds - seconds, 0),
  };
}

export function readingGoalWeek(
  week: LocalReadingWeekSummary,
  changes: readonly GoalChange[],
) {
  const days = week.days.map(({ date, seconds }) => {
    const minutes = seconds === null ? null : goalOnDate(changes, date);
    const progress =
      seconds === null || minutes === null
        ? null
        : goalProgress(seconds, minutes);
    return { date, seconds, minutes, progress };
  });

  return {
    days,
    reachedDays: days.filter((day) => day.progress?.reached === true).length,
    weekSeconds: week.weekSeconds,
  };
}

export function readingDuration(
  seconds: number,
  t: (key: string, ...args: unknown[]) => string,
): string {
  if (seconds > 0 && seconds < 60) return t('Less than 1 minute');

  const wholeMinutes = Math.floor(seconds / 60);
  if (wholeMinutes < 60) return t('{0} min', wholeMinutes);

  const wholeHours = Math.floor(wholeMinutes / 60);
  const remainingMinutes = wholeMinutes % 60;
  if (remainingMinutes) {
    return t('{0} h {1} min', wholeHours, remainingMinutes);
  }
  return t('{0} h', wholeHours);
}

export function goalStatus(
  remaining: number,
  t: (key: string, ...args: unknown[]) => string,
): string {
  if (!remaining) return t("Today's goal reached");
  if (remaining < 60) return t('Less than 1 minute to go');

  const roundedSeconds = Math.ceil(remaining / 60) * 60;
  return t('{0} to go', readingDuration(roundedSeconds, t));
}
