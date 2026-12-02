// Pure synchronous JS: Magpie runs this in MoeJS, not Node or Bun.
const MARKER = "[magpie-turn-guard]";
const WARNING_MARKER = "[turn-guard]";
const DEFAULT_PROVIDERS = {};
const own = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const record = value => value !== null && typeof value === "object" && !Array.isArray(value);

function config(options) {
  const value = record(options) ? options : {};
  if (value.enabled === false) return null;
  const providers = own(value, "providers") ? value.providers : DEFAULT_PROVIDERS;
  if (!record(providers)) throw new Error("turn-guard: providers must be an object");
  if (own(value, "compactionBridge") && value.compactionBridge !== false && value.compactionBridge !== "codex-stdio-v1") {
    throw new Error("turn-guard: compactionBridge must be false or codex-stdio-v1");
  }
  return {
    language: value.language === "en" ? "en" : "zh-CN",
    compactionBridge: value.compactionBridge === "codex-stdio-v1",
    // An explicit providers object replaces the defaults, including {}.
    providers,
  };
}

function ruleFor(settings, provider) {
  if (!settings || !record(settings.providers) || !own(settings.providers, provider)) return null;
  const rule = settings.providers[provider];
  if (rule === false) return null;
  if (!record(rule)) throw new Error("turn-guard: provider rule must be an object or false");
  const warnAt = own(rule, "warnAt") ? rule.warnAt : 80;
  const stopAt = own(rule, "stopAt") ? rule.stopAt : 0;
  const compactAt = own(rule, "compactAt") ? rule.compactAt : 0;
  for (const n of [warnAt, stopAt, compactAt]) {
    if (!Number.isSafeInteger(n) || n < 0) throw new Error("turn-guard: thresholds must be non-negative safe integers");
  }
  if (warnAt && stopAt && stopAt < warnAt) throw new Error("turn-guard: stopAt must be at least warnAt");
  if (compactAt && stopAt && stopAt <= compactAt) throw new Error("turn-guard: stopAt must be greater than compactAt");
  return { warnAt, stopAt, compactAt };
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

function utf8Length(text) {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i++;
      } else {
        bytes += 3;
      }
    } else bytes += 3;
  }
  return bytes;
}

function itemsOf(body, protocol) {
  if (protocol === "responses") return Array.isArray(body.input) ? body.input : [];
  if (protocol === "gemini") return Array.isArray(body.contents) ? body.contents : [];
  return Array.isArray(body.messages) ? body.messages : [];
}

const COMPACT_LEAD = 2048;
const COMPACT_SYSTEMS = [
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
const COMPACT_ASKS = [
  { ask: "Your task is to create a detailed summary of the conversation so far" },
  { ask: "You are performing a CONTEXT CHECKPOINT COMPACTION." },
  { ask: "You are now given a task to compact this conversation context" },
  { ask: "END OF CONVERSATION TO COMPACT.", opens: "Compact this conversation into a context summary:" },
  { ask: "Merge the previous summary with the new conversation." },
  { ask: "Here is the full conversation to compact." },
];

function leads(text, prefix) {
  const at = text.indexOf(prefix);
  return at >= 0 && utf8Length(text.slice(0, at)) <= COMPACT_LEAD;
}

function leadsAny(text, prefixes) {
  for (const prefix of prefixes) if (leads(text, prefix)) return true;
  return false;
}

function compactionAsk(text) {
  for (const rule of COMPACT_ASKS) {
    if (rule.opens) {
      if (text.trim().indexOf(rule.opens) === 0 && text.indexOf(rule.ask) !== -1) return true;
    } else if (leads(text, rule.ask)) {
      return true;
    }
  }
  return false;
}

function contentAsksCompaction(content) {
  if (typeof content === "string") return compactionAsk(content);
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (record(part) && typeof part.text === "string" && compactionAsk(part.text)) return true;
  }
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
  if (leadsAny(textOf(body.instructions) || textOf(body.system), COMPACT_SYSTEMS)) return true;
  if (record(body.systemInstruction) && leadsAny(textOf(body.systemInstruction.parts), COMPACT_SYSTEMS)) return true;
  for (const item of items) {
    if (record(item) && (item.role === "system" || item.role === "developer") &&
        leadsAny(textOf(item.content || item.parts), COMPACT_SYSTEMS)) return true;
  }
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!record(item)) continue;
    if (item.role === "user") return contentAsksCompaction(item.content || item.parts);
  }
  return false;
}

const OUTPUTS = [
  "function_call_output",
  "custom_tool_call_output",
  "computer_call_output",
  "local_shell_call_output",
  "shell_call_output",
  "apply_patch_call_output",
  "tool_search_output",
  "mcp_approval_response",
  "tool_result",
];
const CALLS = [
  "function_call",
  "custom_tool_call",
  "computer_call",
  "web_search_call",
  "file_search_call",
  "code_interpreter_call",
  "image_generation_call",
  "local_shell_call",
  "shell_call",
  "apply_patch_call",
  "mcp_call",
  "mcp_approval_request",
  "tool_search_call",
];
const AGENT_MESSAGES = ["agent_message"];
const COMPACTION_ITEMS = ["compaction", "compaction_summary", "context_compaction"];
const SUMMARY_PREFIX = "Another language model started to solve this problem and produced a summary of its thinking process.";

function isTextPrefill(item) {
  if (item.type === "message" || item.type === undefined) {
    if (item.role !== "assistant" && item.role !== "model") return false;
    const parts = Array.isArray(item.content) ? item.content : (Array.isArray(item.parts) ? item.parts : []);
    for (const part of parts) {
      if (record(part) && (part.type === "tool_use" || part.type === "tool_call" ||
          own(part, "functionCall") || own(part, "toolUse"))) return false;
    }
    return true;
  }
  return false;
}

function endsWithTextPrefill(items, protocol) {
  if (protocol !== "anthropic") return false;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!record(item) || item.type === "reasoning") continue;
    return isTextPrefill(item);
  }
  return false;
}

// Estimate assistant response groups, not raw assistant items. Multiple
// reasoning/message/parallel-call items in one response count only once.
// No module state: retries, different sessions and process restarts are safe.
export function estimateTurns(body, protocol) {
  const items = itemsOf(body, protocol);
  let count = 0;
  let inAssistant = false;
  for (const item of items) {
    if (!record(item)) continue;
    if (COMPACTION_ITEMS.indexOf(item.type) !== -1 ||
        (protocol === "responses" && item.role === "user" && textOf(item.content).indexOf(SUMMARY_PREFIX) === 0)) {
      count = 0;
      inAssistant = false;
      continue;
    }
    if (item.type === "reasoning") continue;
    const parts = Array.isArray(item.content) ? item.content : (Array.isArray(item.parts) ? item.parts : []);
    const resultType = OUTPUTS.indexOf(item.type) !== -1;
    let toolResult = resultType || item.role === "tool" || item.role === "function";
    for (const part of parts) {
      if (record(part) && (part.type === "tool_result" || own(part, "functionResponse"))) toolResult = true;
    }
    if (toolResult || item.role === "user" || AGENT_MESSAGES.indexOf(item.type) !== -1) {
      inAssistant = false;
      continue;
    }
    if (item.role === "assistant" || item.role === "model" || CALLS.indexOf(item.type) !== -1) {
      if (!inAssistant) count++;
      inAssistant = true;
    }
  }
  return count && endsWithTextPrefill(items, protocol) ? count - 1 : count;
}

function message(provider, count, rule, english, stop) {
  const marker = stop ? MARKER : WARNING_MARKER;
  if (english) {
    return marker + " " + provider + ": estimated " + count + " assistant response groups in the current history" +
      (stop ? " (stopAt=" + rule.stopAt + "). Request paused before sending to the provider. " : " (warning threshold=" + rule.warnAt + "). ") +
      "The provider may count turns differently. " +
      (stop ? "In Codex, run /compact, then continue; other clients should compact or start a new chat. Compaction requests remain allowed." :
        "Tell the user soon to run /compact in Codex (or compact/start a new chat in their client). Finish at a safe checkpoint and avoid starting a long tool loop. Do not claim compaction has already happened.");
  }
  return marker + " " + provider + "：当前历史估算已有 " + count + " 组模型回复" +
    (stop ? "（暂停阈值 " + rule.stopAt + "）。请求已在发送至供应商前暂停。" : "（提醒阈值 " + rule.warnAt + "）。") +
    "此估算不等于供应商的精确轮数。" +
    (stop ? "请在 Codex 输入 /compact 压缩后继续；其他客户端请压缩或新建会话。压缩请求仍会放行。" :
      "请尽快明确提醒用户在 Codex 输入 /compact；其他客户端请压缩或新建会话。完成当前安全收尾，避免启动长串工具调用；不要声称已完成压缩。");
}

function supported(protocol) {
  return protocol === "responses" || protocol === "chat" || protocol === "anthropic" || protocol === "gemini";
}

function compactionMessage(provider, count, rule, english) {
  if (english) {
    return MARKER + " " + provider + ": estimated " + count + " assistant response groups (compactAt=" +
      rule.compactAt + "). Requesting Codex context compaction before sending this ordinary request to the provider. " +
      "The provider may count turns differently. This does not mean compaction has completed.";
  }
  return MARKER + " " + provider + "：当前历史估算已有 " + count + " 组模型回复（自动压缩阈值 " +
    rule.compactAt + "）。请求 Codex 在发送本次普通请求前压缩上下文。" +
    "此估算不等于供应商的精确轮数，也不表示压缩已经完成。";
}

// Hard checkpoints can only be decided before routing. No guessing a group.
export function onRequest(body, ctx) {
  if (!record(body) || !supported(ctx.protocol)) return;
  const settings = config(ctx.options);
  if (!settings) return;
  const provider = explicitProvider(body.model || ctx.model);
  const rule = ruleFor(settings, provider);
  if (!rule || (!rule.stopAt && !rule.compactAt) || isCompaction(body, ctx)) return;
  // Cannot safely measure an unresolved incremental request.
  if (body.previous_response_id && itemsOf(body, ctx.protocol).length === 0) return;
  const count = estimateTurns(body, ctx.protocol);
  if (rule.stopAt && count >= rule.stopAt) {
    ctx.reject(400, message(provider, count, rule, settings.language === "en", true));
    return;
  }
  // Only the host can compact the client's local history. Older hosts and
  // other clients keep the existing warning/pause behavior.
  if (rule.compactAt && count >= rule.compactAt && ctx.protocol === "responses" &&
      ctx.agent === "codex" && ctx.stream === true) {
    const reason = compactionMessage(provider, count, rule, settings.language === "en");
    if (typeof ctx.requestCompaction === "function") {
      ctx.requestCompaction(reason);
    } else if (settings.compactionBridge) {
      // The explicitly installed stdio bridge recognizes this structured
      // decision in the real HTTP response, then asks Codex's app-server API.
      ctx.reject(400, "[magpie-turn-guard:compact:v1] " + JSON.stringify({ provider, count, compactAt: rule.compactAt, reason }));
    }
  }
}

// Resolved provider scoping also works with routing groups and later tries.
export function onProvider(body, ctx) {
  if (!record(body) || !supported(ctx.protocol) || !record(ctx.provider)) return;
  const settings = config(ctx.options);
  if (!settings) return;
  const rule = ruleFor(settings, ctx.provider.id);
  if (!rule || isCompaction(body, ctx)) return;
  const count = estimateTurns(body, ctx.protocol);
  const threshold = rule.warnAt;
  if (!threshold || count < threshold) return;
  const warning = message(ctx.provider.id, count, rule, settings.language === "en", false);
  if (ctx.protocol === "responses") {
    // Instructions work with both an input array and Responses string inputs.
    if (body.instructions !== undefined && typeof body.instructions !== "string") return;
    if (typeof body.instructions === "string" && body.instructions.indexOf(WARNING_MARKER) !== -1) return;
    body.instructions = body.instructions ? body.instructions + "\n\n" + warning : warning;
  } else if (ctx.protocol === "anthropic") {
    if (textOf(body.system).indexOf(WARNING_MARKER) !== -1) return;
    if (Array.isArray(body.system)) body.system.push({ type: "text", text: warning });
    else if (body.system === undefined || typeof body.system === "string") body.system = body.system ? body.system + "\n\n" + warning : warning;
    else return;
  } else if (ctx.protocol === "chat") {
    if (!Array.isArray(body.messages)) return;
    for (const item of body.messages) if (item.role === "system" && textOf(item.content).indexOf(WARNING_MARKER) !== -1) return;
    body.messages.unshift({ role: "system", content: warning });
  } else {
    if (body.systemInstruction !== undefined && !record(body.systemInstruction)) return;
    const system = body.systemInstruction || {};
    if (system.parts !== undefined && !Array.isArray(system.parts)) return;
    if (textOf(system.parts).indexOf(WARNING_MARKER) !== -1) return;
    system.parts = (system.parts || []).concat([{ text: warning }]);
    body.systemInstruction = system;
  }
  return body;
}
