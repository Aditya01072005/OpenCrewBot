import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";

test("Calendar read intent respects negation and timezone-aware date boundaries", async () => {
  const { composioReadIntent, calendarRead, formatComposioRead } = await import("../src/lib/server/composio-read.ts");
  const now = new Date("2026-12-05T20:00:00Z");
  const read = (text, zone = "Asia/Kolkata") => composioReadIntent(text, ["composio:googlecalendar"], true, now, zone);
  assert.deepEqual(read("List Google Calendar events today. Do not create, modify or delete events."), {
    name: calendarRead, args: { start: "2026-12-05T18:30:00.000Z", end: "2026-12-06T18:30:00.000Z" },
  });
  assert.deepEqual(read("Show tomorrow's calendar events. Don't create or delete events."), {
    name: calendarRead, args: { start: "2026-12-06T18:30:00.000Z", end: "2026-12-07T18:30:00.000Z" },
  });
  assert.deepEqual(read("List Google Calendar events today", "Invalid/Zone").args, {
    start: "2026-12-05T00:00:00.000Z", end: "2026-12-06T00:00:00.000Z",
  });
  assert.deepEqual(read("List events on 2026-03-08", "America/New_York").args, {
    start: "2026-03-08T05:00:00.000Z", end: "2026-03-09T04:00:00.000Z",
  });
  assert.deepEqual(read("List events on 2026-11-01", "America/New_York").args, {
    start: "2026-11-01T04:00:00.000Z", end: "2026-11-02T05:00:00.000Z",
  });
  assert.match(read("List events today. Do not create, modify or delete events. Then cancel the meeting.").error, /account change/);
  assert.match(read("Delete calendar events tomorrow.").error, /account change/);
  const formatted = formatComposioRead(calendarRead, { items: [
    { summary: "Review", start: { dateTime: "2026-12-06T14:00:00Z" }, end: { dateTime: "2026-12-06T15:30:00Z" } },
    { summary: "Holiday", start: { date: "2026-12-06" }, end: { date: "2026-12-07" } },
    { summary: "Retreat", start: { date: "2026-12-06" }, end: { date: "2026-12-09" } },
  ] }, "Asia/Kolkata");
  assert.match(formatted, /Review.*19:30 GMT\+5:30.*21:00 GMT\+5:30/);
  assert.match(formatted, /Holiday — all day, 2026-12-06\n/);
  assert.match(formatted, /Retreat — all day, 2026-12-06 to 2026-12-08/);
});

test("Composio reads execute pinned actions, surface real results, and fail closed", { timeout: 25_000 }, async (t) => {
  process.env.OPENCREWBOT_TIMEZONE = "Asia/Kolkata";
  process.env.OPENCREWBOT_MOCK = "0";
  process.env.COMPOSIO_API_KEY = "fixture-key";
  process.env.OPENCREWBOT_DATA_DIR = await mkdtemp(join(tmpdir(), "opencrewbot-composio-read-"));
  const { Composio } = await import("@composio/core");
  const { boot, updateBot } = await import("../src/lib/server/service.ts");
  const { db, listBots, listMessages } = await import("../src/lib/server/db.ts");
  const { runTurn, respondToApproval } = await import("../src/lib/server/runtime.ts");
  const { saveSkill, setAgentSkills } = await import("../src/lib/server/skills.ts");
  const { gmailRead, calendarRead } = await import("../src/lib/server/composio-read.ts");
  const sdk = new Composio({ apiKey: "fixture-key" });
  const account = (slug) => ({ id: slug + "-account", toolkit: { slug }, status: "ACTIVE", authConfig: {} });
  t.mock.method(Object.getPrototypeOf(sdk.connectedAccounts), "list", async ({ toolkitSlugs }) => ({
    items: toolkitSlugs.map(account),
  }));
  t.mock.method(Object.getPrototypeOf(sdk.sessions), "create", async () => ({ tools: async () => ({}) }));
  let badSchema = false;
  let failed = false;
  const executed = [];
  const property = (type) => ({ type });
  t.mock.method(Object.getPrototypeOf(sdk.tools), "getRawComposioToolBySlug", async (slug) => ({
    slug, version: "20261125_00", toolkit: { slug: slug.startsWith("GMAIL_") ? "gmail" : "googlecalendar" },
    inputParameters: { type: "object", properties: slug.startsWith("GMAIL_") ? {
      query: property(badSchema ? "number" : "string"), max_results: property("integer"),
      include_payload: property("boolean"), verbose: property("boolean"),
    } : {
      calendarId: property("string"), timeMin: property("string"), timeMax: property("string"),
      maxResults: property("integer"), singleEvents: property("boolean"), orderBy: property("string"), fields: property("string"),
    }, additionalProperties: false },
  }));
  t.mock.method(Object.getPrototypeOf(sdk.tools), "execute", async (slug, options) => {
    executed.push({ slug, options });
    if (failed) return { successful: false, error: "UPSTREAM_PRIVATE_DETAIL", data: { messages: [{ subject: "Fabricated" }] } };
    return { successful: true, error: null, data: slug.startsWith("GMAIL_")
      ? { messages: [{ subject: "Actual subject", sender: "sender@example.test", body: "PRIVATE_BODY" }] }
      : { items: [{ summary: "Actual event", start: { dateTime: "2026-12-06T14:00:00Z" }, end: { dateTime: "2026-12-06T15:00:00Z" } }] } };
  });
  const modelRequests = [];
  t.mock.method(globalThis, "fetch", (url) => {
    if (String(url).includes("/api/chat")) modelRequests.push(url);
    throw new Error("Unexpected network activity in the fixture.");
  });
  await boot();
  const scout = (await listBots()).find((bot) => bot.name === "Scout");
  const bot = await updateBot(scout.id, { approval: "readonly", connections: ["composio:gmail", "composio:googlecalendar"] });
  const turn = (id, content) => runTurn({ bot, conversationId: `task:${id}`, content });
  const prompt = 'Find Gmail emails with subject "Meeting notes".';
  const start = performance.now();
  const gmail = await turn("gmail", prompt);
  const gmailMs = Math.round(performance.now() - start);
  assert.equal(gmail.status, "done", gmail.error);
  assert.ok(gmail.parts.some((part) => part.kind === "tool" && part.name === gmailRead && part.status === "done"));
  assert.match(gmail.parts.find((part) => part.kind === "text").text, /Actual subject.*sender@example.test/);
  assert.doesNotMatch(JSON.stringify(gmail.parts), /PRIVATE_BODY/);
  assert.equal(executed[0].options.arguments.query, 'subject:"Meeting notes"');
  assert.equal(executed[0].options.connectedAccountId, "gmail-account");

  const calendarStart = performance.now();
  const calendar = await turn("calendar", "List my Google Calendar events on 2026-12-06. Do not create, modify or delete events.");
  const calendarMs = Math.round(performance.now() - calendarStart);
  assert.equal(calendar.status, "done", calendar.error);
  assert.ok(calendar.parts.some((part) => part.kind === "tool" && part.name === calendarRead && part.status === "done"));
  assert.equal(executed[1].options.arguments.timeMin, "2026-12-05T18:30:00.000Z");
  assert.equal(executed[1].options.arguments.timeMax, "2026-12-06T18:30:00.000Z");
  assert.match(executed[1].options.arguments.fields, /summary,start,end/);
  assert.match(calendar.parts.find((part) => part.kind === "text").text, /Actual event.*19:30.*20:30/);
  t.diagnostic(`Fixture latency with zero model calls: Gmail ${gmailMs} ms, Calendar ${calendarMs} ms`);

  failed = true;
  const failure = await turn("failed", prompt);
  assert.equal(failure.status, "error");
  assert.equal(failure.parts.some((part) => part.kind === "text"), false);
  assert.doesNotMatch(JSON.stringify(failure.parts), /Fabricated|UPSTREAM_PRIVATE_DETAIL/);
  badSchema = true;
  const before = executed.length;
  assert.equal((await turn("wrong-schema", prompt)).status, "error");
  assert.equal((await turn("write", "Send a Gmail email to someone.")).status, "error");
  assert.equal((await turn("mixed", prompt + " Then delete it.")).status, "error");
  assert.equal(executed.length, before);

  const skill = await saveSkill({ name: "Text only", instructions: "Reply briefly.", capabilities: [], tools: [] });
  await setAgentSkills(bot.id, [skill.id]);
  assert.equal((await turn("skill-denied", prompt)).status, "error");
  assert.equal(executed.length, before);
  await setAgentSkills(bot.id, []);
  await updateBot(bot.id, { approval: "ask" });
  const asking = turn("ask", prompt);
  let pending;
  for (let index = 0; index < 100 && !pending; index++) {
    pending = (await listMessages("task:ask")).at(-1)?.parts.find((part) => part.kind === "tool" && part.status === "awaiting-approval");
    if (!pending) await delay(30);
  }
  assert.ok(pending);
  assert.equal(executed.length, before);
  await respondToApproval("task:ask", bot.id, pending.toolCallId, false);
  assert.equal((await asking).status, "error");
  assert.equal(executed.length, before);
  const audit = await (await db()).execute({ sql: "SELECT event FROM approval_audit WHERE request_id = ? ORDER BY rowid", args: [pending.toolCallId] });
  assert.deepEqual(audit.rows.map((row) => row.event), ["requested", "decline"]);
  assert.equal(modelRequests.length, 0);
});
