import { body, handle } from "@/lib/server/http";
import { cancelTask, getTask, resumeTask } from "@/lib/server/tasks";

export function GET(_request: Request, ctx: RouteContext<"/api/tasks/[id]">) {
  return handle(async () => (await getTask((await ctx.params).id)) ??
    Response.json({ error: "Task not found." }, { status: 404 }));
}

export function PATCH(request: Request, ctx: RouteContext<"/api/tasks/[id]">) {
  return handle(async () => {
    const { id } = await ctx.params;
    const input = await body<{ action?: unknown } | null>(request);
    if (input?.action === "cancel") return { task: await cancelTask(id) };
    if (input?.action === "resume") return { task: await resumeTask(id) };
    return Response.json({ error: "Choose cancel or resume." }, { status: 400 });
  });
}
