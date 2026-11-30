import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { estimateTurns, isCompaction, onRequest, onProvider } from "../src/index.js";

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
function context(protocol = "responses", options = {}, provider = "xingchiapi") {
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
    assert.match(JSON.stringify(output), /magpie-turn-guard/);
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
  });
  test(protocol + ": warnings are idempotent", () => {
    const input = body(80, protocol), ctx = context(protocol);
    onProvider(input, ctx);
    const once = clone(input);
    onProvider(input, ctx);
    assert.deepEqual(input, once);
  });
}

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

test("tool result blocks are boundaries, never extra replies", () => {
  for (const [protocol, input] of [
    ["anthropic", { messages: [{ role: "assistant", content: [{ type: "tool_use" }] }, { role: "user", content: [{ type: "tool_result" }] }, { role: "assistant", content: "done" }] }],
    ["gemini", { contents: [{ role: "model", parts: [{ functionCall: {} }] }, { role: "user", parts: [{ functionResponse: {} }] }, { role: "model", parts: [{ text: "done" }] }] }],
    ["chat", { messages: [{ role: "assistant", tool_calls: [{}] }, { role: "tool", content: "ok" }, { role: "assistant", content: "done" }] }],
  ]) assert.equal(estimateTurns(input, protocol), 2);
});

test("compaction item resets earlier history but is not a request bypass", () => {
  for (const type of ["compaction", "compaction_summary"]) {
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
  input.input[0].content = "You are performing a CONTEXT CHECKPOINT COMPACTION.";
  input.input.push({ role: "user", content: "Explain the string: You are performing a CONTEXT CHECKPOINT COMPACTION." });
  input.client_metadata = { "x-codex-turn-metadata": "broken{" };
  assert.equal(isCompaction(input, ctx), false);
  onRequest(input, ctx); assert.equal(ctx.rejection.status, 400);
});

test("other providers remain untouched even above 100", () => {
  const input = body(200, "responses", "other/model"), ctx = context("responses", {}, "other"), before = clone(input);
  assert.equal(onRequest(input, ctx), undefined);
  assert.equal(onProvider(input, ctx), undefined);
  assert.deepEqual(input, before);
  assert.equal(ctx.rejection, undefined);
});

test("any provider ID can receive custom thresholds; explicit map replaces defaults", () => {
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
  assert.equal(pkg.main, undefined); assert.equal(pkg.exports, undefined);
  assert.match(readFileSync(new URL("../" + pkg.magpie.middleware, import.meta.url), "utf8"), /export function onProvider/);
});
