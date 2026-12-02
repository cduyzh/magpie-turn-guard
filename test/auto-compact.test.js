import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { estimateTurns, onRequest, onProvider } from "../src/index.js";

const configured = { providers: { xingchiapi: { warnAt: 80, compactAt: 80, stopAt: 90 } } };

function history(count) {
  const input = [];
  for (let i = 0; i < count; i++) {
    input.push({ role: "user", content: "question " + i }, { role: "assistant", content: "reply " + i });
  }
  input.push({ role: "user", content: "continue" });
  return input;
}

function request(count, model = "xingchiapi/model") {
  return { model, stream: true, input: history(count) };
}

function context(options = configured) {
  return {
    agent: "codex", protocol: "responses", stream: true, path: "/v1/responses", options,
    provider: { id: "xingchiapi" },
    requestCompaction(reason) { this.compaction = reason; return true; },
    reject(status, message) { this.rejection = { status, message }; },
  };
}

test("automatic compaction is opt-in; configured warning rules still warn and stop", () => {
  for (const options of [{ providers: { xingchiapi: { warnAt: 80, stopAt: 90 } } },
    { providers: { xingchiapi: { warnAt: 80, compactAt: 0, stopAt: 90 } } }]) {
    const ctx = context(options), input = request(80);
    onRequest(input, ctx);
    assert.equal(ctx.compaction, undefined);
    assert.match(JSON.stringify(onProvider(input, ctx)), /\/compact/);
    onRequest(request(90), ctx);
    assert.equal(ctx.rejection.status, 400);
  }
});

test("Codex requests compaction at the configured boundary without changing history", () => {
  for (const count of [0, 79, 80, 81, 89]) {
    const input = request(count), before = structuredClone(input), ctx = context();
    assert.equal(onRequest(input, ctx), undefined);
    assert.equal(typeof ctx.compaction === "string", count >= 80, "count=" + count);
    assert.equal(ctx.rejection, undefined);
    assert.deepEqual(input, before);
    if (count >= 80) {
      assert.match(ctx.compaction, /magpie-turn-guard/);
      assert.match(ctx.compaction, /请求 Codex/);
      assert.match(ctx.compaction, /不表示压缩已经完成/);
    }
  }
});

test("hard stop takes priority over automatic compaction", () => {
  for (const count of [90, 91, 100]) {
    const ctx = context();
    onRequest(request(count), ctx);
    assert.equal(ctx.compaction, undefined);
    assert.equal(ctx.rejection.status, 400);
    assert.match(ctx.rejection.message, /\/compact/);
  }
});

test("old hosts and unsupported Codex surfaces retain warning/pause fallback", () => {
  const variants = [
    ctx => { delete ctx.requestCompaction; },
    ctx => { ctx.requestCompaction = undefined; },
    ctx => { ctx.agent = "another-client"; },
    ctx => { delete ctx.agent; },
    ctx => { ctx.stream = false; },
    ctx => { delete ctx.stream; },
  ];
  for (const setup of variants) {
    const ctx = context(), input = request(80);
    setup(ctx);
    onRequest(input, ctx);
    assert.equal(ctx.compaction, undefined);
    assert.match(JSON.stringify(onProvider(input, ctx)), /\/compact/);
    onRequest(request(90), ctx);
    assert.equal(ctx.rejection.status, 400);
  }
  for (const protocol of ["chat", "anthropic", "gemini"]) {
    const ctx = context(); ctx.protocol = protocol;
    const input = request(80);
    delete input.input;
    input[protocol === "gemini" ? "contents" : "messages"] = history(80).map(item =>
      protocol === "gemini" && item.role === "assistant" ? { ...item, role: "model" } : item);
    onRequest(input, ctx);
    assert.equal(ctx.compaction, undefined);
    assert.match(JSON.stringify(onProvider(input, ctx)), /\/compact/);
  }
});

test("a declined compaction request falls through to the ordinary warning", () => {
  const ctx = context(), input = request(80);
  ctx.requestCompaction = () => false;
  onRequest(input, ctx);
  assert.equal(ctx.rejection, undefined);
  assert.match(JSON.stringify(onProvider(input, ctx)), /\/compact/);
});

test("automatic compaction scopes to explicit configured providers", () => {
  for (const model of ["another/model", "group/smart", "groups/smart", "smart"]) {
    const input = request(85, model), before = structuredClone(input), ctx = context();
    onRequest(input, ctx);
    assert.equal(ctx.compaction, undefined, model);
    assert.equal(ctx.rejection, undefined, model);
    assert.deepEqual(input, before);
  }
  const ctx = context({ providers: { another: { warnAt: 0, compactAt: 2, stopAt: 3 } } });
  onRequest(request(2, "another/model"), ctx);
  assert.match(ctx.compaction, /another/);
  const prefixed = context();
  onRequest(request(80, "magpie/xingchiapi/model"), prefixed);
  assert.match(prefixed.compaction, /xingchiapi/);
});

test("automatic compaction can be configured without a hard stop", () => {
  const ctx = context({ providers: { xingchiapi: { warnAt: 0, compactAt: 2, stopAt: 0 } } });
  onRequest(request(2), ctx);
  assert.match(ctx.compaction, /自动压缩阈值 2/);
  assert.equal(ctx.rejection, undefined);
});

test("compaction requests bypass both automatic compaction and the hard stop", () => {
  const setups = [
    (input, ctx) => { ctx.path = "/v1/responses/compact"; },
    input => { input.input.push({ type: "compaction_trigger" }); },
    input => { input.instructions = "You are a context summarization agent."; },
    input => { input.client_metadata = { "x-codex-turn-metadata": { compaction: {} } }; },
    input => { input.input.at(-1).content = "You are performing a CONTEXT CHECKPOINT COMPACTION. Summarize now."; },
  ];
  for (const setup of setups) {
    const input = request(100), ctx = context(); setup(input, ctx);
    const before = structuredClone(input);
    onRequest(input, ctx);
    assert.equal(ctx.compaction, undefined);
    assert.equal(ctx.rejection, undefined);
    assert.equal(onProvider(input, ctx), undefined);
    assert.deepEqual(input, before);
  }
});

test("compacted history resets automatic compaction and fresh sessions share no count", () => {
  for (const type of ["compaction", "compaction_summary", "context_compaction"]) {
    const input = request(100), ctx = context();
    input.input.push({ type, encrypted_content: "summary" }, ...history(2));
    assert.equal(estimateTurns(input, "responses"), 2);
    onRequest(input, ctx);
    assert.equal(ctx.compaction, undefined);
    assert.equal(ctx.rejection, undefined);
    input.input.push(...history(78));
    onRequest(input, ctx);
    assert.match(ctx.compaction, /80/);
  }
  const old = context(); onRequest(request(80), old);
  const fresh = context(); onRequest(request(1), fresh);
  assert.equal(fresh.compaction, undefined);
});

test("automatic threshold counts tool reply batches rather than raw parallel calls", () => {
  const input = request(0), ctx = context({ providers: { xingchiapi: { warnAt: 0, compactAt: 2, stopAt: 3 } } });
  input.input.push(
    { type: "reasoning", id: "r1" },
    { type: "function_call", call_id: "a", name: "tool", arguments: "{}" },
    { type: "function_call", call_id: "b", name: "tool", arguments: "{}" },
    { type: "function_call_output", call_id: "a", output: "ok" },
    { type: "function_call_output", call_id: "b", output: "ok" },
  );
  assert.equal(estimateTurns(input, "responses"), 1);
  onRequest(input, ctx);
  assert.equal(ctx.compaction, undefined);
  input.input.push({ type: "tool_search_call", call_id: "c" }, { type: "tool_search_output", call_id: "c", tools: [] });
  assert.equal(estimateTurns(input, "responses"), 2);
  onRequest(input, ctx);
  assert.match(ctx.compaction, /自动压缩阈值 2/);
});

test("unresolved incremental requests are not compacted", () => {
  const ctx = context({ providers: { xingchiapi: { warnAt: 0, compactAt: 1, stopAt: 2 } } });
  onRequest({ model: "xingchiapi/model", stream: true, previous_response_id: "previous", input: [] }, ctx);
  assert.equal(ctx.compaction, undefined);
  assert.equal(ctx.rejection, undefined);
});

test("automatic compaction reason supports English without claiming completion", () => {
  const ctx = context({ ...configured, language: "en" });
  onRequest(request(80), ctx);
  assert.match(ctx.compaction, /Requesting Codex context compaction/);
  assert.match(ctx.compaction, /does not mean compaction has completed/);
});

test("invalid automatic thresholds are diagnosed before calling the host", () => {
  for (const compactAt of [-1, 1.5, "80", null, Number.MAX_SAFE_INTEGER + 1]) {
    const ctx = context({ providers: { xingchiapi: { warnAt: 0, compactAt, stopAt: 90 } } });
    assert.throws(() => onRequest(request(80), ctx), /thresholds must/);
    assert.equal(ctx.compaction, undefined);
  }
  for (const stopAt of [79, 80]) {
    const ctx = context({ providers: { xingchiapi: { warnAt: 0, compactAt: 80, stopAt } } });
    assert.throws(() => onRequest(request(80), ctx), /stopAt must be greater than compactAt/);
  }
});

test("schema exposes an opt-in compactAt with the runtime integer bounds", () => {
  const schema = JSON.parse(readFileSync(new URL("../options.schema.json", import.meta.url), "utf8"));
  const compactAt = schema.properties.providers.additionalProperties.oneOf[1].properties.compactAt;
  assert.equal(compactAt.default, 0);
  assert.equal(compactAt.minimum, 0);
  assert.equal(compactAt.maximum, Number.MAX_SAFE_INTEGER);
});

test("explicit stdio bridge emits a structured pause on existing Magpie hosts", () => {
  const ctx = context({ ...configured, compactionBridge: "codex-stdio-v1" });
  delete ctx.requestCompaction;
  const input = request(80), before = structuredClone(input);
  onRequest(input, ctx);
  assert.deepEqual(input, before);
  assert.equal(ctx.rejection.status, 400);
  const prefix = "[magpie-turn-guard:compact:v1] ";
  assert.equal(ctx.rejection.message.startsWith(prefix), true);
  const value = JSON.parse(ctx.rejection.message.slice(prefix.length));
  assert.equal(value.provider, "xingchiapi");
  assert.equal(value.count, 80);
  assert.equal(value.compactAt, 80);
  assert.match(value.reason, /不表示压缩已经完成/);
});

test("bridge protocol is opt-in and the hard stop retains its ordinary actionable error", () => {
  for (const compactionBridge of [undefined, false]) {
    const options = { ...configured };
    if (compactionBridge !== undefined) options.compactionBridge = compactionBridge;
    const ctx = context(options); delete ctx.requestCompaction;
    onRequest(request(80), ctx);
    assert.equal(ctx.rejection, undefined);
  }
  const ctx = context({ ...configured, compactionBridge: "codex-stdio-v1" });
  delete ctx.requestCompaction;
  onRequest(request(90), ctx);
  assert.equal(ctx.rejection.status, 400);
  assert.equal(ctx.rejection.message.includes("[magpie-turn-guard:compact:v1]"), false);
  assert.match(ctx.rejection.message, /\/compact/);
});

test("bridge mode preserves compaction bypass and unsupported-client compatibility", () => {
  for (const setup of [ctx => { ctx.agent = "other"; }, ctx => { ctx.stream = false; }, ctx => { delete ctx.agent; }]) {
    const ctx = context({ ...configured, compactionBridge: "codex-stdio-v1" });
    delete ctx.requestCompaction; setup(ctx);
    const input = request(80);
    onRequest(input, ctx);
    assert.equal(ctx.rejection, undefined);
    assert.match(JSON.stringify(onProvider(input, ctx)), /\/compact/);
  }
  const ctx = context({ ...configured, compactionBridge: "codex-stdio-v1" });
  delete ctx.requestCompaction;
  const input = request(100); input.input.push({ type: "compaction_trigger" });
  onRequest(input, ctx);
  assert.equal(ctx.rejection, undefined);
});

test("bridge mode cannot request automatic compaction for a routed group or another provider", () => {
  for (const model of ["group/smart", "another/model"]) {
    const ctx = context({ ...configured, compactionBridge: "codex-stdio-v1" });
    delete ctx.requestCompaction;
    onRequest(request(85, model), ctx);
    assert.equal(ctx.rejection, undefined);
  }
});

test("native host compaction capability is preferred when also opting into the bridge", () => {
  const ctx = context({ ...configured, compactionBridge: "codex-stdio-v1" });
  onRequest(request(80), ctx);
  assert.equal(typeof ctx.compaction, "string");
  assert.equal(ctx.rejection, undefined);
});

test("unknown bridge protocols are rejected rather than silently emitting a marker", () => {
  for (const compactionBridge of [true, "codex-stdio-v2", "enabled", null]) {
    assert.throws(() => onRequest(request(80), context({ ...configured, compactionBridge })), /compactionBridge must/);
  }
  const schema = JSON.parse(readFileSync(new URL("../options.schema.json", import.meta.url), "utf8"));
  assert.equal(schema.properties.compactionBridge.default, false);
  assert.deepEqual(schema.properties.compactionBridge.enum, [false, "codex-stdio-v1"]);
});
