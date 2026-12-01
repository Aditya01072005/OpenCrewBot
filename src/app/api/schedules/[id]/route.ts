import { body, handle } from "@/lib/server/http";
import { controlSchedule, scheduleHistory, writeSchedule } from "@/lib/server/schedules";

type Context = { params: Promise<{ id: string }> };

export function GET(request: Request, context: Context) {
  return handle(async () => ({
    history: await scheduleHistory((await context.params).id, new URL(request.url).searchParams.get("before") ?? undefined),
  }));
}

export function PUT(request: Request, context: Context) {
  return handle(async () => ({ schedule: await writeSchedule(await body(request), (await context.params).id) }));
}

export function PATCH(request: Request, context: Context) {
  return handle(async () => {
    const input = await body<{ action?: unknown } | null>(request);
    return controlSchedule((await context.params).id, input?.action);
  });
}

export function DELETE(_request: Request, context: Context) {
  return handle(async () => { await controlSchedule((await context.params).id, "delete"); });
}
