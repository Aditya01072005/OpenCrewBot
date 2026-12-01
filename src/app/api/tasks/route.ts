import { body, handle } from "@/lib/server/http";
import { createTask, listTasks } from "@/lib/server/tasks";

export function GET() {
  return handle(async () => ({ tasks: await listTasks() }));
}

export function POST(request: Request) {
  return handle(async () => Response.json({ task: await createTask(await body(request)) }, { status: 201 }));
}
