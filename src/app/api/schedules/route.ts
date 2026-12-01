import { body, handle } from "@/lib/server/http";
import { scheduleTimezone } from "@/lib/server/schedule-time";
import { listSchedules, writeSchedule } from "@/lib/server/schedules";

export function GET() {
  return handle(async () => ({ schedules: await listSchedules(), timezone: scheduleTimezone() }));
}

export function POST(request: Request) {
  return handle(async () => Response.json({ schedule: await writeSchedule(await body(request)) }, { status: 201 }));
}
