// Connected apps through Composio: one key, OAuth handled by Composio, and
// hundreds of apps (Slack, GitHub, Gmail, Notion…). This install is one
// Composio "user"; every bot shares its connected accounts, and each bot only
// gets the apps you switch on for it.
import { randomUUID } from "node:crypto";
import { Composio } from "@composio/core";
import { MastraProvider } from "@composio/mastra";
import type { ToolsInput } from "@mastra/core/agent";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { ComposioApp } from "@/lib/shared/types";
import { getSetting, setSetting } from "./db";
import { COMPOSIO_ACTION_TOOL, COMPOSIO_TOOLS, type ToolCheck } from "./tool-permissions";
import { calendarRead, calendarReadInput, composioReads, formatComposioRead, gmailRead, gmailReadInput, isComposioRead } from "./composio-read";

/** Shown first in the Connections panel; search finds the rest. */
export const FEATURED_APPS = ["slack", "github", "gmail", "googlecalendar", "notion", "linear", "googledrive", "jira"];

const g = globalThis as unknown as { __opencrewbotComposio?: { key: string; client: Composio<MastraProvider> } };

function client(): Composio<MastraProvider> | null {
  const apiKey = process.env.COMPOSIO_API_KEY;
  if (!apiKey) return null;
  if (g.__opencrewbotComposio?.key !== apiKey) {
    g.__opencrewbotComposio = { key: apiKey, client: new Composio({ apiKey, provider: new MastraProvider() }) };
  }
  return g.__opencrewbotComposio.client;
}

/** A stable id for this install, created once and kept in settings. */
async function userId(): Promise<string> {
  const existing = await getSetting<string>("composio.userId");
  if (existing) return existing;
  const id = `opencrewbot-${randomUUID()}`;
  await setSetting("composio.userId", id);
  return id;
}

function requireClient(): Composio<MastraProvider> {
  const c = client();
  if (!c) throw new Error("Set COMPOSIO_API_KEY in .env and restart the app to connect apps.");
  return c;
}

/** Apps with their connection state. With a search term, searches Composio's whole catalog. */
export async function listApps(search?: string): Promise<ComposioApp[]> {
  const c = requireClient();
  const session = await c.create(await userId(), { manageConnections: false });
  const result = await session.toolkits(search ? { search, limit: 20 } : { toolkits: FEATURED_APPS, limit: FEATURED_APPS.length });
  const apps = result.items.map((t) => ({
    slug: t.slug,
    name: t.name,
    logo: t.logo,
    connected: Boolean(t.connection?.isActive),
  }));
  if (search) return apps;
  // Keep the featured order, then anything else already connected.
  const connected = await c.connectedAccounts.list({ userIds: [await userId()], statuses: ["ACTIVE"] });
  const extra = connected.items.map((a) => a.toolkit.slug).filter((slug) => !FEATURED_APPS.includes(slug));
  const extraApps = extra.length
    ? (await session.toolkits({ toolkits: [...new Set(extra)], limit: extra.length })).items.map((t) => ({
        slug: t.slug,
        name: t.name,
        logo: t.logo,
        connected: true,
      }))
    : [];
  return [...apps.sort((a, b) => FEATURED_APPS.indexOf(a.slug) - FEATURED_APPS.indexOf(b.slug)), ...extraApps];
}

/** Start the sign-in flow for an app. Composio sends the person back to `callbackUrl`. */
export async function connectApp(slug: string, callbackUrl: string): Promise<string> {
  const c = requireClient();
  const session = await c.create(await userId(), { manageConnections: false });
  const request = await session.authorize(slug, { callbackUrl });
  if (!request.redirectUrl) throw new Error(`Composio didn't return a sign-in link for ${slug}.`);
  return request.redirectUrl;
}

/** Remove every connected account this install has for an app. */
export async function disconnectApp(slug: string): Promise<void> {
  const c = requireClient();
  for (const account of await accountsFor(c, [slug])) await c.connectedAccounts.delete(account.id);
}

async function accountsFor(c: Composio<MastraProvider>, slugs: string[], active = false) {
  const user = await userId();
  const accounts = [];
  let cursor: string | undefined;
  do {
    const page = await c.connectedAccounts.list({
      userIds: [user], toolkitSlugs: slugs, cursor, ...(active ? { statuses: ["ACTIVE"] } : {}),
    });
    accounts.push(...page.items);
    cursor = page.nextCursor || undefined;
  } while (cursor);
  return accounts;
}

function enabled(account: Awaited<ReturnType<typeof accountsFor>>[number]) {
  return account.status === "ACTIVE" && !account.isDisabled && !account.authConfig.isDisabled;
}

/** Tools for the given apps, as one Composio session. Composio exposes a small set of
 * meta tools (search, then execute) instead of every action, which keeps the tool
 * list short enough for open models. */
export async function composioTools(slugs: string[]): Promise<{ tools: ToolsInput; authorize: ToolCheck }> {
  const c = client();
  const unavailable = { tools: {}, authorize: async () => { throw new Error("No connected app is authorized."); } };
  if (!c || slugs.length === 0) return unavailable;
  const pinned = new Map<string, string>();
  for (const account of await accountsFor(c, slugs, true)) {
    const slug = account.toolkit.slug;
    if (slugs.includes(slug) && enabled(account) && !pinned.has(slug)) pinned.set(slug, account.id);
  }
  if (!pinned.size) return unavailable;
  const toolkits = [...pinned.keys()];
  const owner = await userId();
  const session = await c.create(owner, {
    toolkits,
    connectedAccounts: Object.fromEntries(pinned),
    manageConnections: false,
  });
  const listed = (await session.tools()) as unknown as ToolsInput;
  const executeRead = async (name: keyof typeof composioReads, args: Record<string, unknown>, signal?: AbortSignal) => {
    const { app, action } = composioReads[name];
    const connectedAccountId = pinned.get(app);
    if (!connectedAccountId) throw new Error("No connected account is authorized for this read.");
    const options = { signal };
    const metadata = await c.tools.getRawComposioToolBySlug(action, undefined, options).catch(() => null);
    if (!metadata || metadata.slug !== action || metadata.toolkit?.slug !== app ||
      !metadata.version || metadata.version === "latest" || !metadata.inputParameters) {
      throw new Error("Composio could not verify the configured read action and schema.");
    }
    let valid = false;
    try {
      valid = z.fromJSONSchema(metadata.inputParameters as Parameters<typeof z.fromJSONSchema>[0]).safeParse(args).success;
    } catch { /* Unsupported metadata must fail closed. */ }
    if (!valid) throw new Error("The Composio read arguments did not match the current tool schema.");
    const result = await c.tools.execute(action, {
      userId: owner, connectedAccountId, version: metadata.version, arguments: args,
    }, options).catch(() => null);
    if (result?.successful !== true || result.error) throw new Error("Composio read failed. No results were verified.");
    return { answer: formatComposioRead(name, result.data) };
  };
  const direct: ToolsInput = {};
  if (pinned.has("gmail")) direct[gmailRead] = createTool({
    id: gmailRead, description: "Search Gmail by a subject phrase.", inputSchema: gmailReadInput,
    execute: ({ subject }, context) => executeRead(gmailRead, {
      query: `subject:"${subject}"`, max_results: 10, include_payload: false, verbose: false,
    }, context.abortSignal),
  });
  if (pinned.has("googlecalendar")) direct[calendarRead] = createTool({
    id: calendarRead, description: "Read events on the primary Google Calendar.", inputSchema: calendarReadInput,
    execute: ({ start, end }, context) => executeRead(calendarRead, {
      calendarId: "primary", timeMin: start, timeMax: end, maxResults: 10, singleEvents: true, orderBy: "startTime",
      fields: "items(summary,start,end),nextPageToken",
    }, context.abortSignal),
  });
  return {
    tools: { ...Object.fromEntries(COMPOSIO_TOOLS.filter((name) => Object.hasOwn(listed, name)).map((name) => [name, listed[name]])), ...direct },
    authorize: async (name, args) => {
      let targets = isComposioRead(name) ? [composioReads[name].app] : toolkits;
      if (name === COMPOSIO_ACTION_TOOL) {
        const calls = (args as { tools?: { tool_slug?: unknown }[] } | undefined)?.tools;
        if (!Array.isArray(calls) || !calls.length) throw new Error("Expected a batch of connected app actions.");
        targets = await Promise.all(calls.map(async (call) => {
          if (typeof call?.tool_slug !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(call.tool_slug) || call.tool_slug.startsWith("COMPOSIO_")) {
            throw new Error("Invalid connected app action.");
          }
          const action = await c.tools.getRawComposioToolBySlug(call.tool_slug);
          const slug = action.toolkit?.slug;
          if (!slug || !pinned.has(slug)) throw new Error("This app is not authorized for the bot.");
          return slug;
        }));
      }
      const required = [...new Set(targets)];
      const active = await accountsFor(c, required, true);
      if (required.some((slug) => !active.some((account) =>
        account.toolkit.slug === slug && account.id === pinned.get(slug) && enabled(account)
      ))) throw new Error("A connected app is no longer authorized. Reconnect it before trying again.");
    },
  };
}
