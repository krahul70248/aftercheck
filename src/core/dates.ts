/**
 * Calendar dates are plain `YYYY-MM-DD` strings everywhere in aftercheck.
 * "Today" is the local date of the machine running the command (UTC on GitHub Actions).
 */

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

export const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DURATION_PATTERN = /^(\d+)\s*(h|d|w)$/;

export function isValidDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** The local calendar date of `now`, as YYYY-MM-DD. */
export function localDate(now: Date): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export function addDays(date: string, days: number): string {
  const base = new Date(`${date}T00:00:00Z`).getTime();
  return new Date(base + days * DAY_MS).toISOString().slice(0, 10);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function daysBetween(from: string, to: string): number {
  const a = new Date(`${from}T00:00:00Z`).getTime();
  const b = new Date(`${to}T00:00:00Z`).getTime();
  return Math.round((b - a) / DAY_MS);
}

export function isDuration(text: string): boolean {
  return DURATION_PATTERN.test(text.trim());
}

/** Parses `12h`, `5d` or `2w` into milliseconds. */
export function parseDuration(text: string): number {
  const match = DURATION_PATTERN.exec(text.trim());
  if (!match) {
    throw new Error(`"${text}" is not a duration. Use hours, days or weeks, like 12h, 5d or 2w.`);
  }
  const amount = Number(match[1]);
  const unit = match[2];
  const milliseconds = amount * (unit === "h" ? HOUR_MS : unit === "w" ? 7 * DAY_MS : DAY_MS);
  if (!Number.isSafeInteger(milliseconds)) {
    throw new Error(`"${text}" is a duration outside the supported range.`);
  }
  return milliseconds;
}

export function formatDuration(ms: number): string {
  if (ms % DAY_MS === 0) return `${ms / DAY_MS}d`;
  if (ms % HOUR_MS === 0) return `${ms / HOUR_MS}h`;
  return `${(ms / DAY_MS).toFixed(1)}d`;
}

/**
 * Turns user input into a calendar date: `YYYY-MM-DD`, `today`, `tomorrow`,
 * or a duration from today (`5d`, `2w`; hours round up to whole days).
 */
export function resolveDate(input: string, today: string): string {
  const text = input.trim().toLowerCase();
  if (text === "today") return today;
  if (text === "tomorrow") return addDays(today, 1);
  if (isValidDate(text)) return text;
  if (isDuration(text)) return addDays(today, Math.ceil(parseDuration(text) / DAY_MS));
  throw new Error(`"${input}" is not a date. Use YYYY-MM-DD, today, tomorrow, or a duration like 5d or 2w.`);
}

/** "due today", "2 days overdue", "due in 3 days"… */
export function whenText(due: string, today: string): string {
  const days = daysBetween(today, due);
  if (days === 0) return "due today";
  if (days === -1) return "1 day overdue";
  if (days < 0) return `${-days} days overdue`;
  if (days === 1) return "due tomorrow";
  return `due in ${days} days`;
}

/** A date (midnight UTC) or an ISO datetime, as an instant. */
export function parseInstant(value: string): Date {
  // Date accepts overflow days (e.g. February 30) by silently rolling into March.
  const day = value.slice(0, 10);
  if (!isValidDate(day) || (value.length !== 10 && !/^\d{4}-\d{2}-\d{2}T/.test(value))) {
    throw new Error(`"${value}" is not a date or an ISO datetime.`);
  }
  const parsed = DATE_PATTERN.test(value) ? new Date(`${value}T00:00:00Z`) : new Date(value);
  if (Number.isNaN(parsed.getTime())) throw new Error(`"${value}" is not a date or an ISO datetime.`);
  return parsed;
}

/** The end of a calendar day (the next midnight, UTC). */
export function endOfDay(date: string): Date {
  return new Date(new Date(`${date}T00:00:00Z`).getTime() + DAY_MS);
}

export const MS = { day: DAY_MS, hour: HOUR_MS } as const;
