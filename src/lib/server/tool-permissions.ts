import type { ToolsInput } from "@mastra/core/agent";
import type { ToolCategory } from "@mastra/core/agent-controller";
import type { ToolExecutionContext } from "@mastra/core/tools";
import type { ApprovalMode, Bot, BotTools } from "../shared/types";

export const CODE_MODE_TOOL = "execute_typescript";
export const COMPOSIO_ACTION_TOOL = "COMPOSIO_MULTI_EXECUTE_TOOL";
export const COMPOSIO_SCHEMA_TOOL = "COMPOSIO_GET_TOOL_SCHEMAS";
export const COMPOSIO_SEARCH_TOOL = "COMPOSIO_SEARCH_TOOLS";
export const COMPOSIO_TOOLS = [COMPOSIO_ACTION_TOOL, COMPOSIO_SCHEMA_TOOL, COMPOSIO_SEARCH_TOOL];

const features = new Map<string, keyof BotTools>([
  ["web_search", "webSearch"], ["read_page", "webSearch"], ["crawl_site", "webSearch"],
  ["memory_add", "memory"], ["memory_edit", "memory"],
  ["team_memory_add", "memory"],
  [CODE_MODE_TOOL, "codeMode"], ["ask_user", "askUser"],
]);

export function isApprovalMode(value: unknown): value is ApprovalMode {
  return value === "readonly" || value === "ask" || value === "full";
}

export function toolCategory(name: string): ToolCategory {
  if (name === "team_memory_add") return "other";
  if (features.get(name) === "webSearch" || name === CODE_MODE_TOOL || name === "ask_user") return "read";
  if (name === COMPOSIO_SEARCH_TOOL || name === COMPOSIO_SCHEMA_TOOL) return "read";
  if (name.startsWith("mcp_") || name.startsWith("COMPOSIO_")) return "mcp";
  if (features.get(name) === "memory") return "edit";
  if (name.startsWith("browser_")) return "execute";
  return "other";
}

export function categoryPolicy(mode: ApprovalMode, category: ToolCategory): "allow" | "deny" | "ask" {
  if (category === "read") return "allow";
  if (mode === "readonly" || !isApprovalMode(mode)) return "deny";
  if (category === "edit" || (category !== "other" && mode === "full")) return "allow";
  return "ask";
}

export function toolFeature(name: string): keyof BotTools | undefined {
  return name.startsWith("browser_") ? "browser" : features.get(name);
}

export function toolPolicy(bot: Bot, name: string): "allow" | "deny" | "ask" {
  const feature = toolFeature(name);
  if (feature && bot.tools?.[feature] !== true) return "deny";
  return categoryPolicy(bot.approval, toolCategory(name));
}

type ToolCheckpoint = (outcome: "returned" | "error") => Promise<void>;
export type ToolCheck = (name: string, args: unknown, context?: ToolExecutionContext) => Promise<void | ToolCheckpoint>;

/** Keep the Mastra tool instance, schemas and execute receiver intact. */
export function guardTool<T extends ToolsInput[string]>(name: string, tool: T, check: ToolCheck): T {
  if (!("execute" in tool) || typeof tool.execute !== "function") throw new Error("Expected a server-side tool.");
  const execute = tool.execute.bind(tool) as (args: unknown, context?: ToolExecutionContext) => unknown;
  tool.execute = async (args: unknown, context?: ToolExecutionContext) => {
    const checkpoint = await check(name, args, context);
    let outcome: "returned" | "error" = "error";
    try {
      context?.abortSignal?.throwIfAborted();
      const result = await execute(args, context);
      outcome = "returned";
      return result;
    } finally {
      await checkpoint?.(outcome);
    }
  };
  return tool;
}
