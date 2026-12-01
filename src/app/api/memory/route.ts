import { body, handle } from "@/lib/server/http";
import { deleteMemoryEntry, listMemory, requireMemoryScope, saveMemoryEntry } from "@/lib/server/knowledge";
import { InputError } from "@/lib/server/errors";

async function selection(request: Request) {
  const params = new URL(request.url).searchParams;
  const scope = await requireMemoryScope({ scope: params.get("scope"), ownerId: params.get("ownerId") });
  return { params, scope };
}

export function GET(request: Request) {
  return handle(async () => {
    const { params, scope } = await selection(request);
    const page = Number(params.get("page") ?? 0);
    if (!Number.isInteger(page) || page < 0 || page > 10) throw new InputError("Invalid memory page.");
    const entries = await listMemory(scope, params.get("q") ?? "", page * 50, 51);
    return { entries: entries.slice(0, 50), more: entries.length > 50 };
  });
}

export function POST(request: Request) {
  return handle(async () => {
    const { scope } = await selection(request);
    return saveMemoryEntry(scope, await body(request));
  });
}

export function PATCH(request: Request) {
  return handle(async () => {
    const { params, scope } = await selection(request);
    const id = params.get("id");
    if (!id) throw new InputError("Choose a memory entry.");
    return saveMemoryEntry(scope, await body(request), id);
  });
}

export function DELETE(request: Request) {
  return handle(async () => {
    const { params, scope } = await selection(request);
    const id = params.get("id");
    if (!id) throw new InputError("Choose a memory entry.");
    await deleteMemoryEntry(scope, id);
  });
}
