import type { Schedule } from "../shared/schedules";

const minute = 60_000;
const day = 1_440 * minute;
const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone: string) {
  let format = formatters.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone, calendar: "iso8601", numberingSystem: "latn", hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    });
    formatters.set(timezone, format);
  }
  return format;
}

export function scheduleTimezone() {
  const value = process.env.OPENCREWBOT_TIMEZONE?.trim() || "UTC";
  try {
    return formatter(value).resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}

export function civilTime(value: string) {
  if (!/^[2-9]\d{3}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) return NaN;
  const result = Date.parse(value + ":00.000Z");
  return Number.isFinite(result) && new Date(result).toISOString().slice(0, 16) === value ? result : NaN;
}

function localTime(instant: number, timezone: string) {
  const fields = Object.fromEntries(formatter(timezone).formatToParts(instant).map(({ type, value }) => [type, value]));
  return Date.parse(`${fields.year}-${fields.month}-${fields.day}T${fields.hour}:${fields.minute}:00Z`);
}

/** Choose the earlier instant in a fold and move forward by the gap for a nonexistent time. */
function atTimezone(civil: number, timezone: string) {
  const offsets = new Set<number>();
  for (const sample of [civil - 2 * day, civil, civil + 2 * day]) {
    offsets.add(localTime(sample, timezone) - sample);
  }
  const candidates = [...offsets].map((offset) => civil - offset).sort((a, b) => a - b);
  return candidates.find((instant) => localTime(instant, timezone) === civil) ??
    candidates.find((instant) => localTime(instant, timezone) > civil)!;
}

/** First occurrence strictly after the cutoff. Recurrence stays anchored to the original start. */
export function nextOccurrence(schedule: Schedule, cutoff: number): string | null {
  const civil = civilTime(schedule.startsAt);
  const first = atTimezone(civil, schedule.timezone);
  const iso = (instant: number) => new Date(instant).toISOString();
  if (first > cutoff) return iso(first);
  if (schedule.kind === "once") return null;
  if (schedule.kind === "interval") {
    const step = schedule.intervalMinutes! * minute;
    return iso(first + (Math.floor((cutoff - first) / step) + 1) * step);
  }
  const step = schedule.kind === "daily" ? day : 7 * day;
  const periods = Math.floor((localTime(cutoff, schedule.timezone) - civil) / step);
  let candidate = civil + Math.max(0, periods) * step;
  let instant = atTimezone(candidate, schedule.timezone);
  // During a fold the wall clock may have moved behind an occurrence that already ran.
  while (instant <= cutoff) {
    candidate += step;
    instant = atTimezone(candidate, schedule.timezone);
  }
  return iso(instant);
}
