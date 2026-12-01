import { handle } from "@/lib/server/http";
import { removeServer } from "@/lib/server/mcp-servers";
import { connectionsChanged } from "@/lib/server/connectors";
import { removeBotConnection } from "@/lib/server/db";

export async function DELETE(_request: Request, ctx: RouteContext<"/api/connections/mcp/[id]">) {
  const { id } = await ctx.params;
  return handle(async () => {
    await removeServer(id);
    await removeBotConnection(`mcp:${id}`);
    await connectionsChanged();
  });
}
