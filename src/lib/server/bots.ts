import { applyCloudPolicy } from "./cloud-policy";
import { randomUUID } from "node:crypto";
import type { Bot, BotInput } from "../shared/types";
import { listBots } from "./db";

function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24) || "bot";
}

export async function uniqueHandle(wanted: string, exceptId?: string): Promise<string> {
  const taken = new Set((await listBots()).filter((b) => b.id !== exceptId).map((b) => b.handle));
  const base = slug(wanted);
  let handle = base;
  for (let n = 2; taken.has(handle) || ["everyone", "all"].includes(handle); n++) handle = `${base}${n}`;
  return handle;
}

export function botIdentity(text: string | undefined) {
  return typeof text === "string" ? text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "") : "";
}

export async function prepareBot(
  input: BotInput,
  id = randomUUID().slice(0, 8)
): Promise<Bot> {
  const tools: Partial<Bot["tools"]> = input.tools ?? {};

  const bot: Bot = {
    ...input,
    id,
    provisioning: undefined,
    name: input.name.trim(),
    approval: input.approval ?? "ask",
    tools: {
      webSearch: false,
      memory: false,
      codeMode: false,
      browser: false,
      askUser: false,
      ...tools,
    },
    connections: input.connections ?? [],
    handle: await uniqueHandle(input.handle || input.name),
    createdAt: new Date().toISOString(),
  };

  return applyCloudPolicy(bot);
}
