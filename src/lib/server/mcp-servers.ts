// Your own MCP servers (GitHub's remote server, a company server, anything
// that speaks MCP over HTTP). Tokens are stored server-side in the app's
// database and never sent to the browser.
import { randomUUID } from "node:crypto";
import { MCPClient } from "@mastra/mcp";
import type { ToolsInput } from "@mastra/core/agent";
import type { McpServer } from "@/lib/shared/types";
import { getSetting, setSetting } from "./db";
import { InputError } from "./errors";

interface StoredServer {
  id: string;
  name: string;
  url: string;
  /** Sent as `Authorization: Bearer <token>`. */
  token?: string;
  /** Extra headers, e.g. a toolset filter. Values can be secret too. */
  headers?: Record<string, string>;
}

const KEY = "mcp.servers";

async function stored(): Promise<StoredServer[]> {
  return (await getSetting<StoredServer[]>(KEY)) ?? [];
}

function toPublic(s: StoredServer): McpServer {
  return { id: s.id, name: s.name, url: s.url, hasToken: Boolean(s.token), headerNames: Object.keys(s.headers ?? {}) };
}

export async function listServers(): Promise<McpServer[]> {
  return (await stored()).map(toPublic);
}

/** Tool names are prefixed with the server key, so keep it short and safe. */
export function serverKey(id: string): string {
  return `mcp_${id}`;
}

function validate(input: { name?: string; url?: string }) {
  if (!input.name?.trim()) throw new InputError("Give the server a name.");
  try {
    const url = new URL(input.url ?? "");
    if (url.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(url.hostname)) {
      throw new InputError("Use an https:// URL (http is only allowed for localhost).");
    }
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("That doesn't look like a URL.");
  }
}

export async function addServer(input: { name: string; url: string; token?: string; headers?: Record<string, string> }): Promise<McpServer> {
  validate(input);
  const server: StoredServer = {
    id: randomUUID().slice(0, 6),
    name: input.name.trim().slice(0, 40),
    url: input.url.trim(),
    token: input.token?.trim() || undefined,
    headers: Object.fromEntries(Object.entries(input.headers ?? {}).filter(([k, v]) => k.trim() && v.trim())),
  };
  await setSetting(KEY, [...(await stored()), server]);
  return toPublic(server);
}

export async function removeServer(id: string): Promise<void> {
  await setSetting(
    KEY,
    (await stored()).filter((s) => s.id !== id),
  );
}

function officialGitHub(url: string) {
  const address = new URL(url);
  return address.origin === "https://api.githubcopilot.com" && /^\/mcp(?:\/|$)/.test(address.pathname) &&
    !address.username && !address.password && !address.search && !address.hash;
}

const githubReads = new Set(["list_branches", "list_commits", "get_commit", "get_file_contents"]);

function clientFor(servers: StoredServer[], id: string, readonly = false): MCPClient {
  return new MCPClient({
    id,
    timeout: 30_000,
    servers: Object.fromEntries(
      servers.map((s) => [
        serverKey(s.id),
        {
          url: new URL(s.url),
          requestInit: {
            ...(readonly ? { redirect: "error" as const } : {}),
            headers: {
              ...Object.fromEntries(Object.entries(s.headers ?? {}).filter(([key]) =>
                !readonly || key.toLowerCase() !== "x-mcp-readonly")),
              ...(readonly ? { "X-MCP-Readonly": "true" } : {}),
              ...(s.token ? { Authorization: `Bearer ${s.token}` } : {}),
            },
          },
        },
      ]),
    ),
  });
}

/** Connect once and report how many tools the server offers. */
export async function testServer(id: string): Promise<{ tools: number }> {
  const server = (await stored()).find((s) => s.id === id);
  if (!server) throw new InputError("That server doesn't exist.");
  const client = clientFor([server], `test-${id}-${Date.now()}`);
  try {
    return { tools: Object.keys(await client.listTools()).length };
  } finally {
    await client.disconnect().catch(() => {});
  }
}

/** Tools from the given servers for one bot. The returned close() disconnects them. */
export async function mcpTools(ids: string[], clientId: string, readonly = false) {
  const servers = (await stored()).filter((s) => ids.includes(s.id));
  const tools: ToolsInput = {};
  const sources = new Map<string, string>();
  const errors: string[] = [];
  const github = new Set<string>();
  const clients: MCPClient[] = [];
  // One client per server, so one unreachable server doesn't take the others down.
  for (const server of servers) {
    const trusted = officialGitHub(server.url);
    if (readonly && !trusted) continue;
    const client = clientFor([server], `${clientId}-${server.id}`, readonly);
    clients.push(client);
    try {
      const listed = await client.listTools();
      for (const [name, tool] of Object.entries(listed)) {
        const prefix = `${serverKey(server.id)}_`;
        if (!name.startsWith(prefix)) continue;
        const read = trusted && githubReads.has(name.slice(prefix.length));
        if (readonly && !read) continue;
        if (read) github.add(name);
        tools[name] = tool;
        sources.set(name, server.id);
      }
    } catch (error) {
      errors.push(`${server.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { tools, sources, github, errors, close: async () => void (await Promise.all(clients.map((c) => c.disconnect().catch(() => {})))) };
}
