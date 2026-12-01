import { conversationParam, body, handle } from "@/lib/server/http";
import { respondToApproval } from "@/lib/server/runtime";

export async function POST(
  request: Request,
  ctx: RouteContext<"/api/conversations/[id]/approval">
) {
  const id = conversationParam((await ctx.params).id);

  return handle(async () => {
    const payload = await body<{
      botId: string;
      toolCallId: string;
      approve: boolean;
    }>(request);

    if (
      !payload ||
      typeof payload.botId !== "string" ||
      !payload.botId.trim() ||
      typeof payload.toolCallId !== "string" ||
      !payload.toolCallId.trim() ||
      typeof payload.approve !== "boolean"
    ) {
      return Response.json(
        { error: "Invalid approval request." },
        { status: 400 }
      );
    }

    await respondToApproval(
      id,
      payload.botId,
      payload.toolCallId,
      payload.approve
    );
  });
}