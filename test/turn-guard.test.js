import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { estimateTurns, isCompaction, onRequest, onProvider } from "../src/index.js";

const warningOptions = { providers: { xingchiapi: { warnAt: 80, stopAt: 90 } } };

function history(n, protocol = "responses") {
  const result = [];
  for (let i = 0; i < n; i++) {
    result.push({ role: "user", content: "question " + i });
    result.push({ role: protocol === "gemini" ? "model" : "assistant", content: "reply " + i });
  }
  result.push({ role: "user", content: "continue" });
  return result;
}
function body(n, protocol = "responses", model = "xingchiapi/model") {
  const key = protocol === "responses" ? "input" : protocol === "gemini" ? "contents" : "messages";
  return { model, [key]: history(n, protocol) };
}
function context(protocol = "responses", options = warningOptions, provider = "xingchiapi") {
  return { protocol, model: provider + "/model", path: "/v1/" + (protocol === "responses" ? "responses" : "messages"),
    options, state: {}, provider: { id: provider }, reject(status, message) { this.rejection = { status, message }; } };
}
const clone = value => structuredClone(value);

for (const protocol of ["responses", "chat", "anthropic", "gemini"]) {
  test(protocol + ": counts assistant groups at 0/79/80/89/90", () => {
    for (const n of [0, 79, 80, 89, 90]) assert.equal(estimateTurns(body(n, protocol), protocol), n);
  });
  test(protocol + ": below threshold returns undefined without mutation", () => {
    const input = body(79, protocol), before = clone(input), ctx = context(protocol);
    assert.equal(onRequest(input, ctx), undefined);
    assert.equal(onProvider(input, ctx), undefined);
    assert.deepEqual(input, before);
    assert.equal(ctx.rejection, undefined);
  });
  test(protocol + ": warns at 80 without changing existing history", () => {
    const input = body(80, protocol), before = clone(input), ctx = context(protocol);
    assert.equal(onRequest(input, ctx), undefined);
    const output = onProvider(input, ctx);
    assert.match(JSON.stringify(output), /\[turn-guard\]/);
    assert.match(JSON.stringify(output), /80/);
    const key = protocol === "responses" ? "input" : protocol === "gemini" ? "contents" : "messages";
    if (protocol === "chat") assert.deepEqual(output.messages.slice(1), before.messages);
    else assert.deepEqual(output[key], before[key]);
  });
  test(protocol + ": stops at 90 with recoverable non-retry status", () => {
    const input = body(90, protocol), ctx = context(protocol);
    onRequest(input, ctx);
    assert.equal(ctx.rejection.status, 400);
    assert.match(ctx.rejection.message, /\/compact/);
    assert.match(ctx.rejection.message, /90/);
    assert.match(ctx.rejection.message, /^\[magpie-turn-guard\]/);
  });
  test(protocol + ": warnings are idempotent", () => {
    const input = body(80, protocol), ctx = context(protocol);
    onProvider(input, ctx);
    const once = clone(input);
    onProvider(input, ctx);
    assert.deepEqual(input, once);
  });
}

for (const protocol of ["responses", "chat", "anthropic", "gemini"]) {
  for (const language of ["zh-CN", "en"]) {
    test(protocol + ": " + language + " upstream warning is neutral and idempotent", () => {
      const input = body(80, protocol);
      const ctx = context(protocol, { ...warningOptions, language });
      const output = onProvider(input, ctx);
      const serialized = JSON.stringify(output);
      assert.match(serialized, /\[turn-guard\]/);
      assert.doesNotMatch(serialized, /magpie/i);
      assert.match(serialized, language === "en" ? /estimated 80/ : /估算已有 80/);
      const once = clone(output);
      assert.equal(onProvider(input, ctx), undefined);
      assert.deepEqual(input, once);
      onRequest(body(90, protocol), ctx);
      assert.match(ctx.rejection.message, /^\[magpie-turn-guard\]/);
    });
  }
}

test("unconfigured suppliers remain untouched across protocols even with bridge opt-in", () => {
  for (const protocol of ["responses", "chat", "anthropic", "gemini"]) {
    for (const provider of ["xingchiapi", "another"]) {
      for (const options of [undefined, null, {}, { language: "en" }, { providers: {} },
        { compactionBridge: "codex-stdio-v1" }]) {
        const input = body(200, protocol, provider + "/model"), before = clone(input);
        const ctx = context(protocol, {}, provider);
        ctx.options = options;
        ctx.agent = "codex";
        ctx.stream = true;
        ctx.requestCompaction = reason => { ctx.compaction = reason; };
        assert.equal(onRequest(input, ctx), undefined);
        assert.equal(onProvider(input, ctx), undefined);
        assert.equal(ctx.rejection, undefined);
        assert.equal(ctx.compaction, undefined);
        assert.deepEqual(input, before);
      }
    }
  }
});

test("responses: parallel tool-only calls and reasoning are one reply group", () => {
  const input = { input: [
    { role: "user", content: "work" }, { type: "reasoning", id: "r1" },
    { role: "assistant", content: "checking" },
    { type: "function_call", call_id: "a" }, { type: "function_call", call_id: "b" },
    { type: "function_call_output", call_id: "a", output: "a" },
    { type: "function_call_output", call_id: "b", output: "b" },
    { type: "reasoning", id: "r2" }, { type: "custom_tool_call", call_id: "c" },
    { type: "custom_tool_call_output", call_id: "c", output: "c" },
    { type: "message", role: "assistant", content: "done" },
  ] };
  assert.equal(estimateTurns(input, "responses"), 3);
});

test("real Responses tool search and local shell results keep later replies separate", () => {
  const searched = { input: [] };
  for (let i = 0; i < 100; i++) {
    searched.input.push(
      { role: "user", content: "search " + i },
      { type: "tool_search_call", call_id: "s" + i, arguments: { query: "tool" } },
      { type: "tool_search_output", call_id: "s" + i, tools: [] },
    );
  }
  assert.equal(estimateTurns(searched, "responses"), 100);
  const ctx = context();
  onRequest(searched, ctx);
  assert.equal(ctx.rejection.status, 400);

  const shell = { input: [
    { role: "user", content: "first" },
    { type: "tool_search_call", call_id: "a" },
    { type: "tool_search_call", call_id: "b" },
    { type: "tool_search_output", call_id: "a" },
    { type: "tool_search_output", call_id: "b" },
    { role: "user", content: "second" },
    { role: "assistant", content: "done" },
  ] };
  assert.equal(estimateTurns(shell, "responses"), 2);
});

test("agent messages separate reply groups", () => {
  const input = { input: [
    { role: "user", content: "first" },
    { role: "assistant", content: "one" },
    { type: "agent_message", content: "handoff" },
    { role: "assistant", content: "two" },
  ] };
  assert.equal(estimateTurns(input, "responses"), 2);
});

test("tool result blocks are boundaries, never extra replies", () => {
  for (const [protocol, input] of [
    ["anthropic", { messages: [
      { role: "user", content: "work" },
      { role: "assistant", content: [{ type: "tool_use" }] },
      { role: "user", content: [{ type: "tool_result" }] },
      { role: "assistant", content: "done" },
    ] }],
    ["gemini", { contents: [{ role: "model", parts: [{ functionCall: {} }] }, { role: "user", parts: [{ functionResponse: {} }] }, { role: "model", parts: [{ text: "done" }] }] }],
    ["chat", { messages: [{ role: "assistant", tool_calls: [{}] }, { role: "tool", content: "ok" }, { role: "assistant", content: "done" }] }],
  ]) {
    const expected = protocol === "anthropic" ? 1 : 2;
    assert.equal(estimateTurns(input, protocol), expected);
  }
});

test("compaction item resets earlier history but is not a request bypass", () => {
  for (const type of ["compaction", "compaction_summary", "context_compaction"]) {
    const input = body(100);
    input.input.push({ type, encrypted_content: "opaque" }, ...history(3));
    assert.equal(estimateTurns(input, "responses"), 3);
    assert.equal(isCompaction(input, context()), false);
    const ctx = context(); onRequest(input, ctx);
    assert.equal(ctx.rejection, undefined);
    input.input.push(...history(90));
    onRequest(input, ctx);
    assert.equal(ctx.rejection.status, 400);
  }
});

test("native compaction trigger, compact endpoint and metadata always pass", () => {
  const scenarios = [
    (input, ctx) => input.input.push({ type: "compaction_trigger" }),
    (input, ctx) => { ctx.path = "/v1/responses/compact"; },
    (input, ctx) => { ctx.path = "/responses/compact/"; },
    (input, ctx) => { input.client_metadata = { "x-codex-turn-metadata": '{"compaction":{"implementation":"responses_compaction_v2"}}' }; },
    (input, ctx) => { input.client_metadata = { "x-codex-turn-metadata": { compaction: {} } }; },
    (input, ctx) => input.input.push({ role: "user", content: "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize now." }),
    (input, ctx) => { input.instructions = "You are a context summarization agent."; },
    (input, ctx) => input.input.unshift({ role: "system", content: "You are a context summarization assistant." }),
  ];
  for (const setup of scenarios) {
    const input = body(100), ctx = context(); setup(input, ctx);
    const before = clone(input);
    assert.equal(isCompaction(input, ctx), true);
    onRequest(input, ctx); assert.equal(ctx.rejection, undefined);
    assert.equal(onProvider(input, ctx), undefined);
    assert.deepEqual(input, before);
  }
});

test("Chat developer and Gemini systemInstruction compaction prompts pass", () => {
  const chat = body(95, "chat"), chatCtx = context("chat");
  chat.messages.unshift({ role: "developer", content: "You are a context summarization agent." });
  onRequest(chat, chatCtx); assert.equal(chatCtx.rejection, undefined);
  assert.equal(onProvider(chat, chatCtx), undefined);
  const gemini = body(95, "gemini"), ctx = context("gemini");
  gemini.systemInstruction = { parts: [{ text: "You are a specialized system component responsible for distilling chat history into a structured XML <state_snapshot>" }] };
  onRequest(gemini, ctx); assert.equal(ctx.rejection, undefined);
  assert.equal(onProvider(gemini, ctx), undefined);
});

test("Magpie's full compaction prompt set and 2048-byte lead pass", () => {
  const systems = [
    "You are a helpful AI assistant tasked with summarizing conversations.",
    "You are a context summarization agent.",
    "You are a context summarization assistant.",
    "You are a specialized system component responsible for distilling chat history into a structured XML <state_snapshot>",
    "You are the component that summarizes a conversation when its context window is about to overflow.",
    "You are a context compaction engine. Your summary will REPLACE the original messages in the conversation context window.",
    "You are a helpful assistant that compacts conversation context.",
    "You are compacting a long conversation so it can continue WITHOUT losing context.",
    "You are UPDATING an existing conversation summary with new activity so the conversation can continue WITHOUT losing context.",
  ];
  for (const system of systems) {
    const input = body(95);
    input.instructions = "Claude Code billing header.\n\n" + system;
    assert.equal(isCompaction(input, context()), true, system);
    const ctx = context();
    onRequest(input, ctx);
    assert.equal(ctx.rejection, undefined, system);
  }
  const asks = [
    "Your task is to create a detailed summary of the conversation so far",
    "You are performing a CONTEXT CHECKPOINT COMPACTION.",
    "You are now given a task to compact this conversation context",
    "Merge the previous summary with the new conversation.",
    "Here is the full conversation to compact.",
  ];
  for (const ask of asks) {
    const input = body(95);
    input.input[input.input.length - 1].content = "CRITICAL: Respond with TEXT ONLY.\n\n" + ask;
    assert.equal(isCompaction(input, context()), true, ask);
    const ctx = context();
    onRequest(input, ctx);
    assert.equal(ctx.rejection, undefined, ask);
  }
  const minis = body(95);
  minis.input[minis.input.length - 1].content =
    "Compact this conversation into a context summary:\nconversation\nEND OF CONVERSATION TO COMPACT.";
  assert.equal(isCompaction(minis, context()), true);
});

test("quoted compaction prompt beyond Magpie's lead does not bypass protection", () => {
  const input = body(90);
  input.instructions = "x".repeat(2049) + "You are a context summarization agent.";
  assert.equal(isCompaction(input, context()), false);
  const ctx = context();
  onRequest(input, ctx);
  assert.equal(ctx.rejection.status, 400);

  const multibyte = body(95);
  multibyte.instructions = "你".repeat(683) + "You are a context summarization agent.";
  assert.equal(isCompaction(multibyte, context()), false);
  const multibyteCtx = context();
  onRequest(multibyte, multibyteCtx);
  assert.equal(multibyteCtx.rejection.status, 400);
  const multibyteLead = body(95);
  multibyteLead.instructions = "你".repeat(680) + "You are a context summarization agent.";
  assert.equal(isCompaction(multibyteLead, context()), true);
});

test("Magpie's decoded Codex summary resets history without bypassing later protection", () => {
  const input = body(95), ctx = context();
  input.input.push({ role: "user", content: [{ type: "input_text", text: "Another language model started to solve this problem and produced a summary of its thinking process. Summary follows." }] }, ...history(3));
  assert.equal(estimateTurns(input, "responses"), 3);
  assert.equal(isCompaction(input, ctx), false);
  onRequest(input, ctx); assert.equal(ctx.rejection, undefined);
  input.input.push(...history(90));
  onRequest(input, ctx); assert.equal(ctx.rejection.status, 400);
});

test("quoted compaction prompts and malformed metadata do not disable protection", () => {
  const input = body(90), ctx = context();
  input.client_metadata = { "x-codex-turn-metadata": "broken{" };
  assert.equal(isCompaction(input, ctx), false);
  onRequest(input, ctx); assert.equal(ctx.rejection.status, 400);

  const quoted = body(95);
  quoted.input[quoted.input.length - 1].content =
    "x".repeat(2049) + "You are performing a CONTEXT CHECKPOINT COMPACTION.";
  assert.equal(isCompaction(quoted, context()), false);
  const quotedCtx = context();
  onRequest(quoted, quotedCtx);
  assert.equal(quotedCtx.rejection.status, 400);
});

test("other providers remain untouched even above 100", () => {
  const input = body(200, "responses", "other/model"), ctx = context("responses", warningOptions, "other"), before = clone(input);
  assert.equal(onRequest(input, ctx), undefined);
  assert.equal(onProvider(input, ctx), undefined);
  assert.deepEqual(input, before);
  assert.equal(ctx.rejection, undefined);
});

test("any provider ID can receive custom thresholds; unlisted providers stay inactive", () => {
  const options = { language: "en", providers: { arbitrary: { warnAt: 2, stopAt: 3 } } };
  const ctx = context("responses", options, "arbitrary");
  assert.match(onProvider(body(2, "responses", "arbitrary/m"), ctx).instructions, /estimated 2/);
  onRequest(body(3, "responses", "arbitrary/m"), ctx);
  assert.equal(ctx.rejection.status, 400);
  assert.match(ctx.rejection.message, /Request paused/);
  const original = context("responses", options);
  onRequest(body(100), original);
  assert.equal(original.rejection, undefined);
  assert.equal(onProvider(body(100), original), undefined);
});

test("warn only, stop only, per-provider off and global off", () => {
  for (const providers of [{}, { xingchiapi: false }]) {
    const ctx = context("responses", { providers });
    onRequest(body(100), ctx); assert.equal(ctx.rejection, undefined);
    assert.equal(onProvider(body(100), ctx), undefined);
  }
  const off = context("responses", { enabled: false });
  onRequest(body(100), off); assert.equal(off.rejection, undefined);
  assert.equal(onProvider(body(100), off), undefined);
  const warn = context("responses", { providers: { xingchiapi: { warnAt: 2, stopAt: 0 } } });
  onRequest(body(100), warn); assert.equal(warn.rejection, undefined);
  assert.ok(onProvider(body(100), warn));
  const stop = context("responses", { providers: { xingchiapi: { warnAt: 0, stopAt: 3 } } });
  onRequest(body(3), stop); assert.equal(stop.rejection.status, 400);
  const group = context("responses", { providers: { xingchiapi: { warnAt: 0, stopAt: 3 } } });
  assert.equal(onProvider(body(95, "responses", "group/pool"), group), undefined);
});

test("an Anthropic trailing assistant prefill is not a completed response", () => {
  const input = body(89, "anthropic");
  input.messages.push({ role: "assistant", content: "partial" });
  assert.equal(estimateTurns(input, "anthropic"), 89);
  const ctx = context("anthropic");
  onRequest(input, ctx);
  assert.equal(ctx.rejection, undefined);
  input.messages[input.messages.length - 1].content = [{ type: "tool_use" }];
  assert.equal(estimateTurns(input, "anthropic"), 90);
});

test("resolved routing groups warn only for actual targeted provider", () => {
  const input = body(95, "responses", "group/pool"), ctx = context();
  onRequest(input, ctx); assert.equal(ctx.rejection, undefined);
  assert.ok(onProvider(clone(input), ctx));
  ctx.provider = { id: "other" };
  assert.equal(onProvider(clone(input), ctx), undefined);
});

test("magpie/ prefix is understood for direct checkpoint", () => {
  const ctx = context(); onRequest(body(90, "responses", "magpie/xingchiapi/m"), ctx);
  assert.equal(ctx.rejection.status, 400);
});

test("retries, session interleaving and changed thresholds have no sticky state", () => {
  const ctx = context();
  onRequest(body(90), ctx); assert.equal(ctx.rejection.status, 400);
  delete ctx.rejection;
  for (const n of [1, 79, 80, 2]) { onRequest(body(n), ctx); assert.equal(ctx.rejection, undefined); }
  ctx.options = { providers: { xingchiapi: { warnAt: 100, stopAt: 120 } } };
  onRequest(body(90), ctx); assert.equal(ctx.rejection, undefined);
});

test("invalid rules throw for Magpie's visible fail-open diagnostics", () => {
  for (const rule of [{ warnAt: -1 }, { warnAt: 2.5 }, { warnAt: "80" }, { stopAt: NaN }, { warnAt: 90, stopAt: 80 }, null]) {
    assert.throws(() => onRequest(body(100), context("responses", { providers: { xingchiapi: rule } })), /turn-guard/);
  }
});

test("non-object providers fail with a visible configuration error", () => {
  for (const providers of [null, [], "xingchiapi"]) {
    assert.throws(() => onRequest(body(1), context("responses", { providers })), /providers must be an object/);
  }
});

test("malformed inputs and unsupported protocols fail safely", () => {
  for (const input of [null, [], {}, { input: "hi" }, { input: [null, 1, "x", {}] }]) {
    assert.doesNotThrow(() => onRequest(input, context()));
    assert.doesNotThrow(() => onProvider(input, context()));
  }
  assert.equal(onProvider(body(100), context("unsupported")), undefined);
});

test("existing system/instructions and Anthropic cache controls are preserved", () => {
  const input = body(80); input.instructions = "Original instructions";
  assert.ok(onProvider(input, context()).instructions.startsWith("Original instructions\n\n"));
  const anthropic = body(80, "anthropic");
  const original = { type: "text", text: "Original system", cache_control: { type: "ephemeral" } };
  anthropic.system = [clone(original)];
  onProvider(anthropic, context("anthropic"));
  assert.deepEqual(anthropic.system[0], original);
});

test("package conforms to middleware-only discovery and entry is committed source", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));
  assert.equal(pkg.magpie.middleware, "./src/index.js");
  assert.deepEqual(pkg.magpie.options.providers, {});
  assert.equal(pkg.main, undefined); assert.equal(pkg.exports, undefined);
  assert.match(readFileSync(new URL("../" + pkg.magpie.middleware, import.meta.url), "utf8"), /export function onProvider/);
});
