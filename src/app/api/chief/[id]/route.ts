import { body, handle } from "@/lib/server/http";
import { cancelChiefPlan, decideChiefAgent, getChiefPlan } from "@/lib/server/chief";

export function GET(_request: Request, ctx: RouteContext<"/api/chief/[id]">) {
  return handle(async () => (await getChiefPlan((await ctx.params).id)) ??
    Response.json({ error: "Plan not found." }, { status: 404 }));
}

export function PATCH(request: Request, ctx: RouteContext<"/api/chief/[id]">) {
  return handle(async () => {
    const input = await body<{ action?: unknown } | null>(request);
    if (input?.action === "cancel") return { plan: await cancelChiefPlan((await ctx.params).id) };
    if (input?.action === "approve-agent" || input?.action === "decline-agent") {
      return { plan: await decideChiefAgent((await ctx.params).id, input.action === "approve-agent") };
    }
    return Response.json({ error: "Choose cancel, approve agent, or decline agent." }, { status: 400 });
  });
}
