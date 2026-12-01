import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("Qwen chat streams only the framed answer and keeps explicit reasoning private", { timeout: 25_000 }, async (t) => {
  process.env.OPENCREWBOT_MOCK = "0";
  process.env.OPENCREWBOT_DATA_DIR = await mkdtemp(join(tmpdir(), "opencrewbot-qwen-chat-"));
  process.env.OLLAMA_BASE_URL = "http://qwen-chat.test";
  const { boot } = await import("../src/lib/server/service.ts");
  const { listBots, listMessages } = await import("../src/lib/server/db.ts");
  const { runTurn } = await import("../src/lib/server/runtime.ts");
  const { subscribe } = await import("../src/lib/server/bus.ts");
  await boot();
  const bot = (await listBots()).find((item) => item.name === "Quill");
  const conversationId = `dm:${bot.id}`;
  const encode = new TextEncoder();
  const line = (content, done = false, thinking = undefined) =>
    encode.encode(JSON.stringify({ message: { content, thinking }, done }) + "\n");
  let stream;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(String(url), "http://qwen-chat.test/api/chat");
    const { think, messages, format, tools } = JSON.parse(init.body);
    const latest = messages.findLast((item) => item.role === "user").content;
    if (latest.startsWith("/json")) {
      assert.equal(think, false);
      assert.equal(format, "json");
      assert.equal(tools, undefined);
      return new Response(line(JSON.stringify({ answer: "private prefix</think>Clean JSON." }), true));
    }
    if (latest.startsWith("Recover answer") && !tools) {
      assert.deepEqual(format.required, ["answer"]);
      return new Response(line(JSON.stringify({ answer: "Recovered answer." }), true));
    }
    if (!tools) assert.deepEqual(format.required, ["answer"]);
    else assert.equal(format, undefined);
    if (latest.startsWith("/think")) {
      assert.equal(think, true);
      assert.doesNotMatch(latest, /\/no_think/);
      assert.doesNotMatch(JSON.stringify(messages), /private|think>/i);
      return new Response(line(JSON.stringify({ answer: "Override answer." }), true, "private override reasoning"));
    }
    assert.equal(think, false);
    assert.match(latest, /\/no_think$/);
    if (latest.startsWith("Plain response test") || latest.startsWith("Recover answer")) {
      return new Response(line("private unframed text", true));
    }
    return new Response(new ReadableStream({
      start(controller) {
        stream = controller;
        controller.enqueue(line("private prefix</th", false, "private Ollama thinking field"));
        controller.enqueue(line('ink>{"ans'));
        controller.enqueue(line('wer":"<th'));
        controller.enqueue(line("ink>private framed reasoning</thi"));
        controller.enqueue(line("nk>First "));
      },
    }));
  });
  const deltas = [];
  let resolveFirst;
  const first = new Promise((resolve) => { resolveFirst = resolve; });
  const unsubscribe = subscribe((event) => {
    if (event.type !== "delta" || event.conversationId !== conversationId) return;
    deltas.push(event.delta);
    resolveFirst();
  });
  try {
    const turn = runTurn({ bot, conversationId, content: "Review this example." });
    await Promise.race([first, turn.then(() => assert.fail("Answer did not stream before completion."))]);
    assert.deepEqual(deltas, ["First "]);
    stream.enqueue(line("line\\nSecond \\uD83D"));
    stream.enqueue(line('\\uDE03"}</think>', true));
    stream.close();
    const reply = await turn;
    assert.deepEqual(reply.parts, [{ kind: "text", text: "First line\nSecond 😃" }]);
    const override = await runTurn({ bot, conversationId, content: "/think Check this carefully." });
    assert.deepEqual(override.parts, [{ kind: "text", text: "Override answer." }]);
    const recovered = await runTurn({ bot, conversationId, content: "Recover answer" });
    assert.deepEqual(recovered.parts, [{ kind: "text", text: "Recovered answer." }]);
    const plain = await runTurn({ bot, conversationId, content: "Plain response test" });
    assert.equal(plain.status, "error");
    const structured = await runTurn({ bot, conversationId, content: "/json Return JSON." });
    assert.deepEqual(JSON.parse(structured.parts[0].text), { answer: "Clean JSON." });
    assert.doesNotMatch(JSON.stringify(await listMessages(conversationId)), /private|<\/?think>/i);
    assert.doesNotMatch(deltas.join(""), /private|<\/?think>/i);
  } finally {
    unsubscribe();
  }
});
