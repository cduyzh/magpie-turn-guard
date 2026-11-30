// Pure synchronous JS: Magpie runs this in MoeJS, not Node or Bun.
const MARKER = "[magpie-turn-guard]";
const DEFAULT_PROVIDERS = { xingchiapi: { warnAt: 80, stopAt: 90 } };
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

function config(options) {
  const value = record(options) ? options : {};
  if (value.enabled === false) return null;
  return {
    language: value.language === "en" ? "en" : "zh-CN",
    // An explicit providers object replaces the defaults, including {}.
    providers: own(value, "providers") ? value.providers : DEFAULT_PROVIDERS,
  };
}

function ruleFor(settings, provider) {
  if (!settings || !record(settings.providers) || !own(settings.providers, provider)) return null;
  const rule = settings.providers[provider];
  if (rule === false) return null;
  if (!record(rule)) throw new Error("turn-guard: provider rule must be an object or false");
  const warnAt = own(rule, "warnAt") ? rule.warnAt : 80;
  const stopAt = own(rule, "stopAt") ? rule.stopAt : 0;
  for (const n of [warnAt, stopAt]) {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("turn-guard: thresholds must be non-negative safe integers");
  }
  if (warnAt && stopAt && stopAt < warnAt) throw new Error("turn-guard: stopAt must be at least warnAt");
  return { warnAt, stopAt };
}

function explicitProvider(model) {
  if (typeof model !== "string") return "";
  if (model.indexOf("magpie/") === 0) model = model.slice(7);
  const slash = model.indexOf("/");
  if (slash < 1 || model.indexOf("group/") === 0 || model.indexOf("groups/") === 0) return "";
  return model.slice(0, slash);
}

function textOf(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  let text = "";
  for (const part of content) {
    if (record(part) && typeof part.text === "string") text += part.text + "\n";
  }
  return text;
}

function itemsOf(body, protocol) {
  if (protocol === "responses") return Array.isArray(body.input) ? body.input : [];
  if (protocol === "gemini") return Array.isArray(body.contents) ? body.contents : [];
  return Array.isArray(body.messages) ? body.messages : [];
}

const COMPACT_SYSTEMS = [
  "You are a helpful AI assistant tasked with summarizing conversations.",
  "You are a context summarization agent.",
  "You are a context summarization assistant.",
  "You are a specialized system component responsible for distilling chat history into a structured XML <state_snapshot>",
  "You are the component that summarizes a conversation when its context window is about to overflow.",
];
const COMPACT_ASKS = [
  "You are performing a CONTEXT CHECKPOINT COMPACTION.",
  "Your task is to create a detailed summary of the conversation so far",
  "You are now given a task to compact this conversation context",
];

function startsWithAny(text, prefixes) {
  const start = text.trimStart();
  for (const prefix of prefixes) if (start.indexOf(prefix) === 0) return true;
  return false;
}

// Existing compaction summaries are history boundaries, NOT bypass signals.
export function isCompaction(body, ctx) {
  if (typeof ctx.path === "string" && /\/responses\/compact\/?$/.test(ctx.path)) return true;
  const items = itemsOf(body, ctx.protocol);
  for (const item of items) if (record(item) && item.type === "compaction_trigger") return true;
  const metadata = record(body.client_metadata) ? body.client_metadata["x-codex-turn-metadata"] : null;
  let meta = metadata;
  if (typeof meta === "string") {
    try { meta = JSON.parse(meta); } catch { meta = null; }
  }
  if (record(meta) && record(meta.compaction)) return true;
  if (startsWithAny(textOf(body.instructions) || textOf(body.system), COMPACT_SYSTEMS)) return true;
  if (record(body.systemInstruction) && startsWithAny(textOf(body.systemInstruction.parts), COMPACT_SYSTEMS)) return true;
  for (const item of items) {
    if (record(item) && (item.role === "system" || item.role === "developer") && startsWithAny(textOf(item.content), COMPACT_SYSTEMS)) return true;
  }
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!record(item)) continue;
    if (item.role === "user") return startsWithAny(textOf(item.content || item.parts), COMPACT_ASKS);
  }
  return false;
}

const OUTPUTS = ["function_call_output", "custom_tool_call_output", "computer_call_output", "tool_result"];
const CALLS = ["function_call", "custom_tool_call", "computer_call", "web_search_call", "file_search_call", "code_interpreter_call", "image_generation_call", "local_shell_call", "shell_call", "apply_patch_call", "mcp_call"];
const SUMMARY_PREFIX = "Another language model started to solve this problem and produced a summary of its thinking process.";

// Estimate assistant response groups, not raw assistant items. Multiple
// reasoning/message/parallel-call items in one response count only once.
// No module state: retries, different sessions and process restarts are safe.
export function estimateTurns(body, protocol) {
  const items = itemsOf(body, protocol);
  let count = 0;
  let inAssistant = false;
  for (const item of items) {
    if (!record(item)) continue;
    if (item.type === "compaction" || item.type === "compaction_summary" ||
        (protocol === "responses" && item.role === "user" && textOf(item.content).indexOf(SUMMARY_PREFIX) === 0)) {
      count = 0;
      inAssistant = false;
      continue;
    }
    if (item.type === "reasoning") continue;
    const parts = Array.isArray(item.content) ? item.content : (Array.isArray(item.parts) ? item.parts : []);
    let toolResult = OUTPUTS.indexOf(item.type) !== -1 || item.role === "tool" || item.role === "function";
    for (const part of parts) {
      if (record(part) && (part.type === "tool_result" || own(part, "functionResponse"))) toolResult = true;
    }
    if (toolResult || item.role === "user") {
      inAssistant = false;
      continue;
    }
    if (item.role === "assistant" || item.role === "model" || CALLS.indexOf(item.type) !== -1) {
      if (!inAssistant) count++;
      inAssistant = true;
    }
  }
  return count;
}

function message(provider, count, rule, english, stop) {
  if (english) {
    return MARKER + " " + provider + ": estimated " + count + " assistant response groups in the current history" +
      (stop ? " (stopAt=" + rule.stopAt + "). Request paused before sending to the provider. " : " (warning threshold=" + (rule.warnAt || rule.stopAt) + "). ") +
      "The provider may count turns differently. " +
      (stop ? "In Codex, run /compact, then continue; other clients should compact or start a new chat. Compaction requests remain allowed." :
        "Tell the user soon to run /compact in Codex (or compact/start a new chat in their client). Finish at a safe checkpoint and avoid starting a long tool loop. Do not claim compaction has already happened.");
  }
  return MARKER + " " + provider + "：当前历史估算已有 " + count + " 组模型回复" +
    (stop ? "（暂停阈值 " + rule.stopAt + "）。请求已在发送至供应商前暂停。" : "（提醒阈值 " + (rule.warnAt || rule.stopAt) + "）。") +
    "此估算不等于供应商的精确轮数。" +
    (stop ? "请在 Codex 输入 /compact 压缩后继续；其他客户端请压缩或新建会话。压缩请求仍会放行。" :
      "请尽快明确提醒用户在 Codex 输入 /compact；其他客户端请压缩或新建会话。完成当前安全收尾，避免启动长串工具调用；不要声称已完成压缩。");
}

function supported(protocol) {
  return protocol === "responses" || protocol === "chat" || protocol === "anthropic" || protocol === "gemini";
}

// Hard checkpoints can only be decided before routing. No guessing a group.
export function onRequest(body, ctx) {
  if (!record(body) || !supported(ctx.protocol)) return;
  const settings = config(ctx.options);
  if (!settings) return;
  const provider = explicitProvider(body.model || ctx.model);
  const rule = ruleFor(settings, provider);
  if (!rule || !rule.stopAt || isCompaction(body, ctx)) return;
  // Cannot safely measure an unresolved incremental request.
  if (body.previous_response_id && itemsOf(body, ctx.protocol).length === 0) return;
  const count = estimateTurns(body, ctx.protocol);
  if (count >= rule.stopAt) ctx.reject(400, message(provider, count, rule, settings.language === "en", true));
}

// Resolved provider scoping also works with routing groups and later tries.
export function onProvider(body, ctx) {
  if (!record(body) || !supported(ctx.protocol) || !record(ctx.provider)) return;
  const settings = config(ctx.options);
  if (!settings) return;
  const rule = ruleFor(settings, ctx.provider.id);
  if (!rule || isCompaction(body, ctx)) return;
  const count = estimateTurns(body, ctx.protocol);
  const threshold = rule.warnAt || rule.stopAt;
  if (!threshold || count < threshold) return;
  const warning = message(ctx.provider.id, count, rule, settings.language === "en", false);
  if (ctx.protocol === "responses") {
    // Instructions work with both an input array and Responses string inputs.
    if (body.instructions !== undefined && typeof body.instructions !== "string") return;
    if (typeof body.instructions === "string" && body.instructions.indexOf(MARKER) !== -1) return;
    body.instructions = body.instructions ? body.instructions + "\n\n" + warning : warning;
  } else if (ctx.protocol === "anthropic") {
    if (textOf(body.system).indexOf(MARKER) !== -1) return;
    if (Array.isArray(body.system)) body.system.push({ type: "text", text: warning });
    else if (body.system === undefined || typeof body.system === "string") body.system = body.system ? body.system + "\n\n" + warning : warning;
    else return;
  } else if (ctx.protocol === "chat") {
    if (!Array.isArray(body.messages)) return;
    for (const item of body.messages) if (item.role === "system" && textOf(item.content).indexOf(MARKER) !== -1) return;
    body.messages.unshift({ role: "system", content: warning });
  } else {
    if (body.systemInstruction !== undefined && !record(body.systemInstruction)) return;
    const system = body.systemInstruction || {};
    if (system.parts !== undefined && !Array.isArray(system.parts)) return;
    if (textOf(system.parts).indexOf(MARKER) !== -1) return;
    system.parts = (system.parts || []).concat([{ text: warning }]);
    body.systemInstruction = system;
  }
  return body;
}
