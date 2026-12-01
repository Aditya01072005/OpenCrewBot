import { z } from "zod";

export const gmailRead = "COMPOSIO_READ_GMAIL";
export const calendarRead = "COMPOSIO_READ_CALENDAR";

export const composioReads = {
  [gmailRead]: { app: "gmail", action: "GMAIL_FETCH_EMAILS", label: "Search Gmail" },
  [calendarRead]: { app: "googlecalendar", action: "GOOGLECALENDAR_EVENTS_LIST", label: "List Calendar events" },
} as const;
type ReadName = keyof typeof composioReads;

export function isComposioRead(name: string): name is ReadName {
  return Object.hasOwn(composioReads, name);
}

const subject = z.string().trim().min(1).max(120).regex(/^[^"\\\r\n\x00-\x1f]+$/);
const timestamp = z.iso.datetime();
const day = 86_400_000;
const range = z.object({ start: timestamp, end: timestamp }).strict().refine(({ start, end }) =>
  Date.parse(end) > Date.parse(start) && Date.parse(end) - Date.parse(start) <= 32 * day);
export const gmailReadInput = z.object({ subject }).strict();
export const calendarReadInput = range;

type DirectRead = { name: ReadName; args: Record<string, string> } | { error: string };

// Use the install's configured IANA timezone. An unset or invalid setting
// explicitly falls back to UTC, independently of the server's local timezone.
function calendarTimeZone(value = process.env.OPENCREWBOT_TIMEZONE) {
  try {
    return new Intl.DateTimeFormat("en", { timeZone: value?.trim() || "UTC" }).resolvedOptions().timeZone;
  } catch {
    return "UTC";
  }
}

function dateFormatter(timeZone: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
}

function addDays(date: string, count: number) {
  return new Date(Date.parse(`${date}T00:00:00Z`) + count * day).toISOString().slice(0, 10);
}

function startOfDate(date: string, formatter: Intl.DateTimeFormat) {
  const center = Date.parse(`${date}T00:00:00Z`);
  let lo = center - 2 * day;
  let hi = center + 2 * day;
  // Find the first instant on this local date, including zones whose DST
  // transition skips midnight. Calendar's upper boundary is exclusive.
  while (lo < hi) {
    const mid = lo + Math.floor((hi - lo) / 2);
    if (formatter.format(mid) < date) lo = mid + 1;
    else hi = mid;
  }
  return new Date(lo);
}

export function composioReadIntent(text: string, connections: string[], readOnly: boolean, now = new Date(), timezone?: string): DirectRead | undefined {
  const intent = text.replace(/"[^"\r\n]*"|(?<![\p{L}\p{N}])'[^'\r\n]*'|\x60[^\x60]*\x60/gu, " ");
  const gmail = /\b(?:gmail|GMAIL_FETCH_EMAILS)\b/i.test(intent) || (connections.includes("composio:gmail") && /\b(?:emails?|inbox|subject)\b/i.test(intent));
  const calendar = /\b(?:google calendar|GOOGLECALENDAR_EVENTS_LIST)\b/i.test(intent) || (connections.includes("composio:googlecalendar") && /\b(?:calendar|events?|appointments?)\b/i.test(intent));
  const read = /\b(?:read|search|find|fetch|retrieve|list|show|get|check|look up|what|which|subject|upcoming|GMAIL_FETCH_EMAILS|GOOGLECALENDAR_EVENTS_LIST)\b/i.test(intent);
  if (!gmail && !calendar) return;
  const positive = intent.replace(
    /\b(?:do\s+not|don['’]t|never)\s+(?:send|delete|update|modify|create|cancel|move|forward|reply|trash|archive|schedule)\b(?:\s*(?:,\s*(?:(?:and|or|nor)\s+)?|(?:and|or|nor)\s+)(?:send|delete|update|modify|create|cancel|move|forward|reply|trash|archive|schedule)\b)*/gi,
    " ",
  );
  const write = /\b(?:(?:send|delete|update|modify|create|cancel|move|forward|reply|trash|archive)\b|schedule\s+(?:an?\s+)?(?:event|appointment|meeting)\b)/i.test(positive);
  if (write && (read || readOnly)) {
    return { error: "This request asks for an account change. No connected action was executed." };
  }
  if (!read) return;
  if (gmail && calendar) return { error: "Request Gmail or Google Calendar separately." };
  if (gmail) {
    const term = text.match(/\bsubject(?:\s+(?:contain(?:s|ing)?|is|matching|of|like))?\s*[:=]?\s*["'\x60]([^"'\x60]+)["'\x60]/i)?.[1] ??
      text.match(/\bsubject:\s*([^\s"'\x60]+)/i)?.[1] ?? text.match(/\b(?:find|search(?:\s+for)?)\s+(?:an?\s+)?(?:emails?\s+(?:with\s+(?:the\s+)?subject\s+)?)?["'\x60]([^"'\x60]+)["'\x60]/i)?.[1];
    const parsed = gmailReadInput.safeParse({ subject: term });
    return parsed.success ? { name: gmailRead, args: parsed.data } : { error: 'Enter the Gmail subject in quotes, for example subject: "Meeting notes".' };
  }
  const formatter = dateFormatter(calendarTimeZone(timezone));
  let dates: string[] = text.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [];
  const relative = [...new Set((intent.match(/\b(?:today|tomorrow)\b/gi) ?? []).map((word) => word.toLowerCase()))];
  if (relative.length && dates.length) return { error: "Use Calendar dates or today/tomorrow in one request." };
  if (relative.length) dates = relative.map((word) => addDays(formatter.format(now), word === "tomorrow" ? 1 : 0)).sort();
  if (!dates.length && !/\bupcoming\b/i.test(intent)) return { error: "Provide a Calendar date as YYYY-MM-DD, or ask for today, tomorrow, or upcoming events." };
  if (dates.length > 2 || dates.some((date) => !z.iso.date().safeParse(date).success)) return { error: "Provide one or two valid Calendar dates." };
  const [startDate, lastDate = startDate] = dates;
  const endDate = lastDate ? addDays(lastDate, 1) : undefined;
  if (startDate && endDate && Date.parse(endDate) - Date.parse(startDate) > 31 * day) return { error: "Choose a Calendar range of at most 31 days." };
  const start = startDate ? startOfDate(startDate, formatter) : now;
  const end = endDate ? startOfDate(endDate, formatter) : new Date(start.getTime() + 7 * day);
  const parsed = range.safeParse({ start: start.toISOString(), end: end.toISOString() });
  return parsed.success ? { name: calendarRead, args: parsed.data } : { error: "Choose a Calendar range of at most 31 days." };
}

const record = z.record(z.string(), z.unknown());
const resultItems = z.array(record);

export function formatComposioRead(name: ReadName, data: unknown, timezone?: string): string {
  const result = record.safeParse(data);
  if (!result.success) throw new Error("Composio returned an unrecognized result.");
  const value = result.data;
  const nested = record.safeParse(value.response_data);
  const payload = nested.success ? nested.data : value;
  const items = resultItems.safeParse(name === gmailRead ? payload.messages ?? payload.emails : payload.items);
  if (!items.success) throw new Error("Composio did not return a verifiable result list.");
  if (!items.data.length) return name === gmailRead ? "No matching emails found." : "No events found in the requested range.";
  return items.data.slice(0, 10).map((item) => {
    if (name === gmailRead) {
      const header = (key: string) => {
        const payload = record.safeParse(item.payload);
        const headers = resultItems.safeParse(payload.success ? payload.data.headers : item.headers);
        return headers.success ? headers.data.find((field) => typeof field.name === "string" && field.name.toLowerCase() === key)?.value : undefined;
      };
      const title = line(item.subject ?? header("subject"));
      const sender = line(item.sender ?? item.from ?? header("from"));
      if (!title && !sender) throw new Error("Gmail did not return verifiable subject or sender metadata.");
      return `- ${title || "(no subject)"}${sender ? ` — ${sender}` : ""}`;
    }
    const start = record.safeParse(item.start);
    const end = record.safeParse(item.end);
    if (!start.success || !end.success) throw new Error("Calendar did not return verifiable event times.");
    const title = line(item.summary) || "(untitled event)";
    const allDay = z.iso.date().safeParse(start.data.date);
    const allDayEnd = z.iso.date().safeParse(end.data.date);
    if (allDay.success && allDayEnd.success && allDay.data < allDayEnd.data) {
      const last = addDays(allDayEnd.data, -1);
      return `- ${title} — all day, ${allDay.data}${last === allDay.data ? "" : ` to ${last}`}`;
    }
    const dateTime = z.iso.datetime({ offset: true });
    const from = dateTime.safeParse(start.data.dateTime);
    const to = dateTime.safeParse(end.data.dateTime);
    if (!from.success || !to.success) throw new Error("Calendar did not return verifiable event times.");
    const format = new Intl.DateTimeFormat("en-GB", {
      timeZone: calendarTimeZone(timezone), year: "numeric", month: "short", day: "numeric",
      hour: "2-digit", minute: "2-digit", timeZoneName: "shortOffset",
    });
    return `- ${title} — ${format.format(new Date(from.data))} to ${format.format(new Date(to.data))}`;
  }).join("\n");
}

function line(value: unknown) {
  return typeof value === "string"
    ? value.replace(/[\r\n]+/g, " ").trim().slice(0, 250).replace(/[\\`*_{}\[\]<>]/g, "\\$&")
    : "";
}
