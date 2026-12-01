import { body, handle } from "@/lib/server/http";
import { deleteSkill, listSkills, saveSkill, setAgentSkills } from "@/lib/server/skills";
import { InputError } from "@/lib/server/errors";

export function GET() {
  return handle(listSkills);
}

export function POST(request: Request) {
  return handle(async () => ({ skill: await saveSkill(await body(request)) }));
}

export function PATCH(request: Request) {
  return handle(async () => {
    const id = new URL(request.url).searchParams.get("id");
    if (!id) throw new InputError("Choose a skill.");
    return { skill: await saveSkill(await body(request), id) };
  });
}

export function PUT(request: Request) {
  return handle(async () => {
    const input = await body<{ botId?: unknown; skillIds?: unknown } | null>(request);
    if (typeof input?.botId !== "string") throw new InputError("Choose a bot.");
    await setAgentSkills(input.botId, input.skillIds);
  });
}

export function DELETE(request: Request) {
  return handle(async () => {
    const id = new URL(request.url).searchParams.get("id");
    if (!id) throw new InputError("Choose a skill.");
    await deleteSkill(id);
  });
}
