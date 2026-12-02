#!/usr/bin/env node
// This process owns its child app-server's stdio. It never attaches to a live
// desktop socket, edits token usage, or rewrites the client's conversation.
import http from 'node:http';
import https from 'node:https';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpath, access } from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { StringDecoder } from 'node:string_decoder';
import { estimateTurns } from '../src/index.js';

const MARKER = '[magpie-turn-guard:compact:v1] ';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function providerOf(model) {
  if (typeof model !== 'string') return '';
  if (model.startsWith('magpie/')) model = model.slice(7);
  if (model.startsWith('group/') || model.startsWith('groups/')) return '';
  const slash = model.indexOf('/');
  return slash > 0 ? model.slice(0, slash) : '';
}

function compactionRequest(body) {
  if (body.metadata?.request_kind === 'compaction' || object(body.metadata?.compaction)) return true;
  if (Array.isArray(body.input) && body.input.some(item => object(item) && item.type === 'compaction_trigger')) return true;
  let metadata = body.client_metadata?.['x-codex-turn-metadata'];
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { metadata = null; }
  }
  return metadata?.request_kind === 'compaction' || object(metadata?.compaction);
}

function nativeIdentity(body) {
  if (!object(body) || !UUID.test(body.prompt_cache_key || '')) return null;
  let metadata = body.client_metadata?.['x-codex-turn-metadata'];
  if (typeof metadata === 'string') {
    try { metadata = JSON.parse(metadata); } catch { return null; }
  }
  if (!object(metadata) || metadata.thread_id !== body.prompt_cache_key || typeof metadata.turn_id !== 'string' || !metadata.turn_id) return null;
  if (body.client_metadata.thread_id !== undefined && body.client_metadata.thread_id !== metadata.thread_id) return null;
  if (body.client_metadata.turn_id !== undefined && body.client_metadata.turn_id !== metadata.turn_id) return null;
  return { threadId: metadata.thread_id, turnId: metadata.turn_id };
}

// An error's prose is never enough: only the opted-in plugin's exact marker,
// structured decision, and this request's explicit provider can authorize it.
export function parseCompactionDecision(responseBody, requestBody) {
  if (!object(requestBody) || requestBody.stream !== true || compactionRequest(requestBody)) return null;
  const provider = providerOf(requestBody.model);
  const identity = nativeIdentity(requestBody);
  if (!provider || !identity) return null;
  let response;
  try { response = JSON.parse(responseBody); } catch { return null; }
  const message = response?.error?.message;
  if (typeof message !== 'string' || !message.startsWith(MARKER)) return null;
  let decision;
  try { decision = JSON.parse(message.slice(MARKER.length)); } catch { return null; }
  if (!object(decision) || Object.keys(decision).sort().join(',') !== 'compactAt,count,provider,reason' ||
      decision.provider !== provider || !Number.isSafeInteger(decision.count) ||
      !Number.isSafeInteger(decision.compactAt) || decision.compactAt <= 0 ||
      decision.count < decision.compactAt || typeof decision.reason !== 'string' ||
      decision.reason.length === 0 || decision.reason.length > 16384) return null;
  return { ...identity, ...decision };
}

// JSON-RPC bookkeeping is separate from transport so every transition can be
// checked without a running desktop, credentials, timers or a real provider.
export function createCompactionRelay({ sendToChild, sendToParent, timeoutMs = 180000, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const active = new Map(), pending = new Map(), internal = new Map(), internalIds = new Set();
  const threadCapabilities = new Map(), clientStarts = new Map();
  const blockedTurns = new Set(), blockedUnknownThreads = new Set(), abandonedStarts = new Map(), abandonedCompactions = new Set();
  const prefix = '__magpie_turn_guard_' + randomUUID() + '_';
  let generation = 0, sequence = 0, closed = false;

  function block(threadId, turnId) {
    if (typeof turnId === 'string' && turnId) blockedTurns.add(threadId + '\0' + turnId);
  }

  function cancel(threadId, expected) {
    const entry = pending.get(threadId);
    if (entry && (expected === undefined || entry.generation === expected)) {
      block(threadId, entry.originalTurnId);
      block(threadId, entry.compactTurnId);
      if (entry.phase === 'compacting' && !entry.compactTurnId) abandonedCompactions.add(threadId);
      clearTimer(entry.timer);
      pending.delete(threadId);
    }
    const current = active.get(threadId);
    if (current && (expected === undefined || current.generation === expected) && (current.automatic || current.recoveryParticipant)) block(threadId, current.turnId);
    for (const [id, call] of internal) {
      if (call.threadId === threadId && (expected === undefined || call.generation === expected)) {
        clearTimer(call.timer);
        call.cancelled = true;
        if (call.kind === 'continue') abandonedStarts.set(id, threadId);
      }
    }
  }

  function issue(method, params, kind, token) {
    const id = prefix + ++sequence;
    internalIds.add(id);
    const call = { threadId: params.threadId, generation: token, kind };
    call.timer = setTimer(() => {
      call.cancelled = true;
      cancel(call.threadId, token);
      if (active.get(call.threadId)?.generation === token) active.delete(call.threadId);
    }, timeoutMs);
    call.timer.unref?.();
    internal.set(id, call);
    sendToChild(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  }

  function maybeContinue(threadId) {
    const entry = pending.get(threadId);
    if (!entry || entry.phase !== 'compacting' || !entry.ack || !entry.itemDone || !entry.turnDone ||
        active.get(threadId)?.generation !== entry.generation) return;
    clearTimer(entry.timer);
    pending.delete(threadId);
    const token = ++generation;
    active.set(threadId, { generation: token, turnId: null, requireProgress: entry.count, automatic: true });
    issue('turn/start', { threadId, input: [] }, 'continue', token);
  }

  function compact(threadId, entry) {
    entry.phase = 'compacting';
    entry.ack = false;
    entry.itemDone = false;
    entry.turnDone = false;
    entry.compactTurnId = null;
    issue('thread/compact/start', { threadId }, 'compact', entry.generation);
  }

  function fromParent(line) {
    if (closed) return;
    let message;
    try { message = JSON.parse(line); } catch { sendToChild(line + '\n'); return; }
    const threadId = message.params?.threadId;
    if (typeof threadId === 'string') {
      if (message.method === 'turn/start') {
        cancel(threadId);
        blockedUnknownThreads.delete(threadId);
        const token = ++generation;
        active.set(threadId, { generation: token, turnId: null });
        if (message.id !== undefined) clientStarts.set(message.id, { threadId, generation: token });
      } else if (['turn/steer', 'turn/interrupt', 'thread/unload', 'thread/archive', 'thread/close'].includes(message.method)) {
        cancel(threadId);
        active.delete(threadId);
      } else if (message.method === 'thread/compact/start') {
        cancel(threadId);
        active.delete(threadId);
        abandonedCompactions.delete(threadId);
      }
    }
    sendToChild(line + '\n');
  }

  function fromChild(line) {
    if (closed) return;
    let message;
    try { message = JSON.parse(line); } catch { sendToParent(line + '\n'); return; }
    if (!message.method && internalIds.has(message.id)) {
      const call = internal.get(message.id);
      internal.delete(message.id);
      if (!call) return;
      clearTimer(call.timer);
      abandonedStarts.delete(message.id);
      if (call.kind === 'continue' && typeof message.result?.turn?.id === 'string') {
        if (call.cancelled || active.get(call.threadId)?.generation !== call.generation) block(call.threadId, message.result.turn.id);
        else active.get(call.threadId).turnId = message.result.turn.id;
      }
      if (call.cancelled) return;
      if (message.error) {
        cancel(call.threadId, call.generation);
        if (active.get(call.threadId)?.generation === call.generation) active.delete(call.threadId);
      } else if (call.kind === 'compact') {
        const entry = pending.get(call.threadId);
        if (entry?.generation === call.generation) {
          entry.ack = true;
          maybeContinue(call.threadId);
        }
      }
      return;
    }
    if (!message.method && clientStarts.has(message.id)) {
      const started = clientStarts.get(message.id);
      clientStarts.delete(message.id);
      const current = active.get(started.threadId);
      if (current?.generation === started.generation) {
        if (message.error) {
          cancel(started.threadId, started.generation);
          active.delete(started.threadId);
        } else if (typeof message.result?.turn?.id === 'string') current.turnId = message.result.turn.id;
      }
    }
    // Runtime-created subagents may not accept direct input. A known false
    // capability forbids both compaction and an injected continuation.
    const thread = message.result?.thread || (message.method === 'thread/started' ? message.params?.thread : null);
    if (typeof thread?.id === 'string' && typeof thread.canAcceptDirectInput === 'boolean') {
      threadCapabilities.set(thread.id, thread.canAcceptDirectInput);
      if (!thread.canAcceptDirectInput) {
        cancel(thread.id);
        active.delete(thread.id);
      }
    }
    const params = message.params;
    const threadId = params?.threadId;
    const entry = pending.get(threadId);
    if (message.method === 'turn/started' && typeof params?.turn?.id === 'string') {
      if (entry?.phase === 'compacting') entry.compactTurnId = params.turn.id;
      // turn/start RPC results bind native IDs to the initiating generation.
      // An unsolicited/late notification must never reassign a new user turn.
    }
    if (['item/started', 'item/completed'].includes(message.method) && params?.item?.type === 'contextCompaction' &&
        abandonedCompactions.has(threadId) && !entry) {
      block(threadId, params.turnId);
      abandonedCompactions.delete(threadId);
    }
    if (message.method === 'item/completed' && entry?.phase === 'compacting' && params.item?.type === 'contextCompaction') {
      if (!entry.compactTurnId || entry.compactTurnId === params.turnId) {
        entry.compactTurnId = params.turnId;
        entry.itemDone = true;
        maybeContinue(threadId);
      }
    }
    if (message.method === 'turn/completed') {
      const turn = params?.turn;
      const current = active.get(threadId);
      if (!entry && current?.automatic && !current.turnId && typeof turn?.id === 'string' && turn.status !== 'completed') {
        // Completion can race the internal start reply too. Remember the
        // failed native ID without assigning it to any newer generation.
        block(threadId, turn.id);
      }
      if (entry?.phase === 'waiting-turn' && (!active.get(threadId)?.turnId || active.get(threadId).turnId === turn?.id)) {
        if (turn?.status === 'failed') compact(threadId, entry);
        else cancel(threadId, entry.generation);
      } else if (entry?.phase === 'compacting' && entry.compactTurnId === turn?.id) {
        if (turn.status === 'completed') {
          entry.turnDone = true;
          maybeContinue(threadId);
        } else {
          cancel(threadId, entry.generation);
          active.delete(threadId);
        }
      } else if (!entry && active.get(threadId)?.turnId && active.get(threadId).turnId === turn?.id) {
        if (turn.status !== 'completed' && (current.automatic || current.recoveryParticipant)) block(threadId, turn.id);
        active.delete(threadId);
      }
    }
    sendToParent(line + '\n');
  }

  return {
    fromParent, fromChild,
    capture(threadId, turnId) {
      const current = active.get(threadId);
      return typeof turnId === 'string' && current?.turnId === turnId && !blockedTurns.has(threadId + '\0' + turnId) ? current.generation : undefined;
    },
    blocked(threadId, turnId) {
      if (typeof turnId !== 'string') return blockedUnknownThreads.has(threadId);
      return blockedTurns.has(threadId + '\0' + turnId) ||
        ([...abandonedStarts.values()].includes(threadId) && active.get(threadId)?.turnId !== turnId);
    },
    rejectUnidentifiedContinuation(threadId) {
      const current = active.get(threadId);
      if (!current?.automatic || current.requireProgress === undefined) return false;
      blockedUnknownThreads.add(threadId);
      cancel(threadId, current.generation);
      active.delete(threadId);
      return true;
    },
    observeRequest(threadId, token, count, turnId) {
      const entry = active.get(threadId);
      if (!entry || entry.requireProgress === undefined) return true;
      // The automatic native turn can emit HTTP before its turn/start reply is
      // read from stdio. An unbound request cannot prove that this generation's
      // compacted history shrank, so it must never reach the provider.
      if (entry.generation !== token) {
        block(threadId, turnId);
        cancel(threadId, entry.generation);
        active.delete(threadId);
        return false;
      }
      if (!Number.isSafeInteger(count) || count >= entry.requireProgress) {
        cancel(threadId, token);
        active.delete(threadId);
        return false;
      }
      delete entry.requireProgress;
      return true;
    },
    requestCompaction(threadId, token, decision = {}) {
      const entry = active.get(threadId);
      if (closed || token === undefined || entry?.generation !== token || !entry.turnId || pending.has(threadId) ||
          threadCapabilities.get(threadId) === false ||
          (entry.requireProgress !== undefined && decision.count >= entry.requireProgress)) return false;
      const waiting = { generation: token, phase: 'waiting-turn', count: decision.count };
      waiting.timer = setTimer(() => {
        cancel(threadId, token);
        if (active.get(threadId)?.generation === token) active.delete(threadId);
      }, timeoutMs);
      waiting.timer.unref?.();
      waiting.originalTurnId = entry.turnId;
      entry.recoveryParticipant = true;
      block(threadId, entry.turnId);
      pending.set(threadId, waiting);
      return true;
    },
    close() {
      closed = true;
      for (const call of internal.values()) clearTimer(call.timer);
      for (const entry of pending.values()) clearTimer(entry.timer);
      active.clear(); pending.clear(); internal.clear(); internalIds.clear(); threadCapabilities.clear(); clientStarts.clear();
      blockedTurns.clear(); blockedUnknownThreads.clear(); abandonedStarts.clear(); abandonedCompactions.clear();
    },
  };
}

function headersWithoutHops(headers) {
  const result = { ...headers };
  const connection = String(headers.connection || '').toLowerCase().split(',').map(value => value.trim());
  for (const name of ['host', 'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailer', 'transfer-encoding', 'upgrade', ...connection]) delete result[name];
  return result;
}

export async function createBridgeProxy({ gatewayUrl, relay }) {
  let gateway;
  try { gateway = new URL(gatewayUrl); } catch { throw new Error('invalid gateway URL'); }
  if (!['http:', 'https:'].includes(gateway.protocol) || gateway.search || gateway.hash) throw new Error('unsupported gateway URL');
  const secret = '/' + randomUUID();
  const basePath = secret + '/v1';
  const upstreams = new Set();
  const server = http.createServer(async (req, res) => {
    let local;
    try { local = new URL(req.url, 'http://127.0.0.1'); } catch { res.writeHead(400).end(); return; }
    if (!local.pathname.startsWith(basePath + '/')) { res.writeHead(404).end(); return; }
    const suffix = local.pathname.slice(basePath.length);
    const target = new URL(gateway);
    target.pathname = gateway.pathname.replace(/\/$/, '') + suffix;
    target.search = local.search;
    let body;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      body = Buffer.concat(chunks);
    } catch { if (!res.destroyed) res.writeHead(400).end(); return; }
    let requestBody = null, token;
    const pause = () => res.writeHead(400, { 'content-type': 'application/json' }).end(JSON.stringify({ error: {
      type: 'invalid_request_error',
      message: '[magpie-turn-guard] Automatic continuation paused because the compacted history did not show a lower estimated turn count, or its native turn was cancelled. No provider request was sent. Compact manually or start a new chat.',
    } }));
    if (req.method === 'POST' && suffix === '/responses') {
      try { requestBody = JSON.parse(body); } catch { /* Other responses pass unchanged. */ }
      const identity = nativeIdentity(requestBody);
      const threadId = requestBody?.prompt_cache_key;
      if (UUID.test(threadId || '') && (relay.blocked?.(threadId, identity?.turnId) ||
          (!identity && relay.rejectUnidentifiedContinuation?.(threadId)))) { pause(); return; }
      if (object(requestBody) && requestBody.stream === true && !compactionRequest(requestBody) &&
          identity) {
        token = relay.capture(identity.threadId, identity.turnId);
        const count = requestBody.previous_response_id ? null : estimateTurns(requestBody, 'responses');
        if (relay.observeRequest?.(identity.threadId, token, count, identity.turnId) === false) {
          pause();
          return;
        }
      }
    }
    const headers = headersWithoutHops(req.headers);
    // A future native handshake must not be inherited from an unrelated caller.
    delete headers['x-magpie-auto-compaction'];
    const transport = target.protocol === 'https:' ? https : http;
    const upstream = transport.request(target, { method: req.method, headers }, response => {
      response.once('error', () => res.destroy());
      const outHeaders = headersWithoutHops(response.headers);
      const finish = bytes => {
        if (res.destroyed) return;
        res.writeHead(response.statusCode, outHeaders);
        res.end(bytes);
      };
      if (response.statusCode !== 400 || token === undefined) {
        res.writeHead(response.statusCode, outHeaders);
        response.pipe(res);
        return;
      }
      const chunks = [];
      let length = 0, inspecting = true;
      response.on('data', chunk => {
        if (!inspecting) { res.write(chunk); return; }
        chunks.push(chunk);
        length += chunk.length;
        if (length > 131072) {
          inspecting = false;
          res.writeHead(response.statusCode, outHeaders);
          for (const held of chunks) res.write(held);
          chunks.length = 0;
        }
      });
      response.on('end', () => {
        if (!inspecting) { res.end(); return; }
        const bytes = Buffer.concat(chunks);
        const decision = parseCompactionDecision(bytes.toString('utf8'), requestBody);
        if (decision) relay.requestCompaction(decision.threadId, token, decision);
        finish(bytes);
      });
    });
    upstreams.add(upstream);
    upstream.on('close', () => upstreams.delete(upstream));
    upstream.on('error', () => {
      if (!res.headersSent && !res.destroyed) res.writeHead(502, { 'content-type': 'application/json' }).end('{"error":{"message":"turn-guard gateway connection failed"}}');
      else res.destroy();
    });
    res.on('close', () => { if (!res.writableEnded) upstream.destroy(); });
    upstream.end(body);
  });
  server.requestTimeout = 0;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}${basePath}`,
    async close() {
      for (const request of upstreams) request.destroy();
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    },
  };
}

export function isAppServerSession(args) {
  // Only the first positional argument is a command. In particular, a prompt
  // such as `codex exec app-server` must be delegated without proxy overrides.
  const optionsWithValue = new Set(['-c', '--config', '--enable', '--disable', '--remote', '--remote-auth-token-env',
    '-i', '--image', '-m', '--model', '--local-provider', '-p', '--profile', '-s', '--sandbox', '-C', '--cd',
    '--add-dir', '-a', '--ask-for-approval']);
  const flags = new Set(['--strict-config', '--oss', '--approve-for-me', '--dangerously-bypass-approvals-and-sandbox',
    '--dangerously-bypass-hook-trust', '--worktree', '--search', '--no-alt-screen', '--no-daemon']);
  let index = 0;
  while (index < args.length && args[index].startsWith('-')) {
    const value = args[index], equal = value.indexOf('='), name = equal > 0 ? value.slice(0, equal) : value;
    if (optionsWithValue.has(name)) {
      if (equal < 0 && ++index >= args.length) return false;
    } else if (!(flags.has(value) || (value.length > 2 && optionsWithValue.has(value.slice(0, 2))))) return false;
    index++;
  }
  if (args[index] !== 'app-server') return false;
  const rest = args.slice(index + 1);
  if (rest.some(value => ['daemon', 'proxy', 'generate-ts', 'generate-json-schema', 'help', '--help', '-h', '--print-startup-config'].includes(value))) return false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--listen' && rest[i + 1] !== 'stdio://') return false;
    if (rest[i].startsWith('--listen=') && rest[i] !== '--listen=stdio://') return false;
  }
  return true;
}

function jsonLines(stream, receive) {
  const decoder = new StringDecoder('utf8');
  let held = '';
  stream.on('data', chunk => {
    held += decoder.write(chunk);
    let end;
    while ((end = held.indexOf('\n')) !== -1) {
      const line = held.slice(0, end).replace(/\r$/, '');
      held = held.slice(end + 1);
      receive(line);
    }
  });
  stream.on('end', () => {
    held += decoder.end();
    if (held) receive(held);
  });
}

export async function runBridge(args = process.argv.slice(2), env = process.env) {
  const supplied = env.MAGPIE_TURN_GUARD_CODEX;
  if (!supplied || !path.isAbsolute(supplied)) throw new Error('MAGPIE_TURN_GUARD_CODEX must name the original absolute Codex executable');
  const binary = await realpath(supplied);
  await access(binary, constants.X_OK);
  if (process.argv[1] && binary === await realpath(process.argv[1])) throw new Error('original Codex executable points to this bridge');
  const childEnv = { ...env, CODEX_APP_RUNTIME_CLI_PATH: binary };
  if (!isAppServerSession(args)) {
    return await new Promise((resolve, reject) => {
      const child = spawn(binary, args, { stdio: 'inherit', env: childEnv });
      child.once('error', reject);
      child.once('exit', code => resolve(code ?? 1));
    });
  }
  let child;
  const relay = createCompactionRelay({
    sendToChild: line => { if (child?.stdin.writable) child.stdin.write(line); },
    sendToParent: line => process.stdout.write(line),
  });
  const proxy = await createBridgeProxy({ gatewayUrl: env.MAGPIE_TURN_GUARD_GATEWAY || 'http://127.0.0.1:3425/v1', relay });
  try {
    const overrides = ['-c', 'model_providers.magpie.base_url=' + JSON.stringify(proxy.baseUrl)];
    child = spawn(binary, [...args, ...overrides], { stdio: ['pipe', 'pipe', 'inherit'], env: childEnv });
    child.stdin.on('error', () => { /* The child exit owns shutdown. */ });
    const exited = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', code => resolve(code ?? 1));
    });
    jsonLines(process.stdin, line => relay.fromParent(line));
    jsonLines(child.stdout, line => relay.fromChild(line));
    process.stdin.once('end', () => child.stdin.end());
    const stop = signal => { relay.close(); child.kill(signal); };
    const interrupt = () => stop('SIGINT'), terminate = () => stop('SIGTERM');
    process.once('SIGINT', interrupt);
    process.once('SIGTERM', terminate);
    try { return await exited; }
    finally { process.removeListener('SIGINT', interrupt); process.removeListener('SIGTERM', terminate); }
  } finally {
    relay.close();
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await proxy.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runBridge().then(code => { process.exitCode = code; }, () => {
    console.error('magpie-turn-guard: bridge could not start; check the original Codex executable and gateway configuration');
    process.exitCode = 1;
  });
}
