import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

const root = process.env.MAGPIE_TURN_GUARD_ROOT;
const testHome = process.env.HOME;
const gateway = process.env.MAGPIE_TURN_GUARD_GATEWAY;
const scenario = process.env.MAGPIE_TURN_GUARD_SCENARIO || 'success';
const shouldStop = scenario === 'summary-failure' || scenario === 'interrupt';
const tracePath = path.join(process.env.MAGPIE_TURN_GUARD_EVIDENCE || testHome, `${scenario}-driver-trace.jsonl`);
assert.ok(root && testHome && gateway);
const config = path.join(testHome, '.codex');
const cwd = path.join(testHome, 'work');
await mkdir(config, { recursive: true });
await mkdir(cwd, { recursive: true });
await writeFile(tracePath, '');
await writeFile(path.join(config, 'config.toml'), `model = "${scenario === 'other-provider' ? 'another' : 'xingchiapi'}/e2e-test"
model_provider = "magpie"
model_context_window = 100000
model_auto_compact_token_limit = 90000
[model_providers.magpie]
name = "magpie"
base_url = ${JSON.stringify(gateway)}
wire_api = "responses"
requires_openai_auth = false
[features]
async_compaction = false
`);
const env = { ...process.env, CODEX_HOME: config };
for (const key of Object.keys(env)) if (key.startsWith('OPENAI_')) delete env[key];
const child = spawn(process.execPath, [path.join(root, 'scripts/codex-bridge.mjs'), 'app-server', '--listen', 'stdio://'], {
  cwd, env, stdio: ['pipe', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', data => { stderr += data.toString(); });
let nextID = 0;
const replies = new Map();
const events = [];
const waiters = [];
let ended = false;
let failure;
const lines = createInterface({ input: child.stdout });
function fail(error) {
  failure ||= error;
  for (const waiter of waiters.splice(0)) waiter.reject(error);
  for (const value of replies.values()) value.reject(error);
  replies.clear();
}
lines.on('line', line => {
  appendFileSync(tracePath, line + '\n');
  let message;
  try { message = JSON.parse(line); } catch { fail(new Error(`Bridge wrote non-JSON stdout: ${line}`)); return; }
  if (Object.hasOwn(message, 'id')) {
    const response = replies.get(String(message.id));
    if (response) { replies.delete(String(message.id)); response.resolve(message); return; }
    // Internal bridge RPC results must never leak onto the client's stream.
    fail(new Error(`Unsolicited RPC response: ${JSON.stringify(message)}`));
    return;
  }
  events.push(message);
  for (let i = waiters.length - 1; i >= 0; i--) {
    const waiter = waiters[i];
    if (waiter.predicate(message)) { waiters.splice(i, 1); waiter.resolve(message); }
  }
});
child.on('error', fail);
child.on('exit', (code, signal) => {
  ended = true;
  if (code !== 0 && code !== null) fail(new Error(`Bridge exited ${code}: ${stderr}`));
  else if (signal && signal !== 'SIGTERM') fail(new Error(`Bridge exited ${signal}: ${stderr}`));
});
const deadline = setTimeout(() => fail(new Error(`Codex integration timed out: ${stderr}\nLast events: ${JSON.stringify(events.slice(-8))}`)), 20000);
function rpc(method, params) {
  if (failure) return Promise.reject(failure);
  const id = ++nextID;
  const result = new Promise((resolve, reject) => replies.set(String(id), { resolve, reject }));
  appendFileSync(tracePath, JSON.stringify({ sent: { id, method, params } }) + '\n');
  child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
  return result.then(response => {
    if (response.error) throw new Error(`${method}: ${JSON.stringify(response.error)}`);
    return response.result;
  });
}
function wait(predicate) {
  if (failure) return Promise.reject(failure);
  return new Promise((resolve, reject) => waiters.push({ predicate, resolve, reject }));
}
async function interruptAfterSummaryStarted(threadId, turnId) {
  // A native compaction item starts before it sends its HTTP summary. Wait
  // for the scripted upstream, so this covers cancelling real in-flight I/O.
  for (let attempt = 0; attempt < 200; attempt++) {
    const status = await fetch(process.env.MAGPIE_TURN_GUARD_STATUS).then(response => response.json());
    if (status.summaries > 0) return rpc('turn/interrupt', { threadId, turnId });
    if (failure) throw failure;
    await delay(10);
  }
  throw new Error('The real summary request never reached the isolated upstream');
}
try {
  // app-server derives its HTTP User-Agent from this native client name.
  // Match Codex's real identity so Magpie can scope ctx.agent to "codex".
  await rpc('initialize', { clientInfo: { name: 'codex_cli_rs', version: '0.1' }, capabilities: { experimentalApi: true } });
  child.stdin.write('{"method":"initialized"}\n');
  const started = await rpc('thread/start', { cwd, approvalPolicy: 'never', sandbox: 'read-only', experimentalRawEvents: true });
  const threadID = started.thread.id;
  let interruptPromise;
  for (let index = 0; index < (shouldStop ? 3 : 6); index++) {
    let finalSeen = false;
    let originalFailed = false;
    let compactTurnID;
    let sentInterrupt = false;
    const done = wait(message => {
      if (message.params?.threadId !== threadID) return false;
      if (message.method === 'item/started' && message.params.item?.type === 'contextCompaction') {
        compactTurnID = message.params.turnId;
        if (scenario === 'interrupt' && !sentInterrupt) {
          sentInterrupt = true;
          interruptPromise = interruptAfterSummaryStarted(threadID, compactTurnID);
          interruptPromise.catch(fail);
        }
      }
      if (shouldStop && index === 2 && message.method === 'turn/completed') {
        const status = message.params.turn?.status;
        if (status === 'failed' && !originalFailed) { originalFailed = true; return false; }
        if (originalFailed && message.params.turn?.id === compactTurnID) {
          assert.equal(status, scenario === 'interrupt' ? 'interrupted' : 'failed');
          return true;
        }
      }
      if (message.method === 'item/completed' && message.params.item?.type === 'agentMessage' && message.params.item.text?.startsWith('E2E_FINAL_')) finalSeen = true;
      return finalSeen && message.method === 'turn/completed' && message.params.turn?.status === 'completed';
    });
    await rpc('turn/start', { threadId: threadID, input: [{ type: 'text', text: `E2E_USER_${index}: continue the task.` }] });
    await done;
  }
  if (interruptPromise) await interruptPromise;
  if (shouldStop) {
    const stoppedAt = events.length;
    await delay(100);
    assert.ok(!events.slice(stoppedAt).some(message => message.method === 'turn/started'), 'Bridge resumed after a failed or interrupted summary');
  }
  const compacted = events.filter(message => message.method === 'item/completed' && message.params?.item?.type === 'contextCompaction');
  assert.equal(compacted.length >= 1, scenario === 'success', `Unexpected compaction count: ${compacted.length}`);
  assert.equal(replies.size, 0);
  if (failure) throw failure;
  console.log(JSON.stringify({ scenario, threadID, compactionItems: compacted.length,
    finalMessages: events.filter(message => message.method === 'item/completed' && message.params?.item?.type === 'agentMessage').length,
    clientRPCResponsesClean: true }));
} finally {
  clearTimeout(deadline);
  child.stdin.end();
  const exit = new Promise(resolve => child.once('exit', resolve));
  const forced = setTimeout(() => child.kill('SIGTERM'), 3000);
  if (!ended) await exit;
  clearTimeout(forced);
  lines.close();
  if (stderr.trim()) console.error(stderr.trim());
}
