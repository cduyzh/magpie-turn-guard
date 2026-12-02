import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, writeFile, chmod, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createCompactionRelay, createBridgeProxy, parseCompactionDecision, isAppServerSession, runBridge } from '../scripts/codex-bridge.mjs';

const THREAD = '019a0000-0000-7000-8000-000000000001';
const OTHER = '019a0000-0000-7000-8000-000000000002';
const MARKER = '[magpie-turn-guard:compact:v1] ';
const decision = { provider: 'xingchiapi', count: 80, compactAt: 80, reason: 'Requesting context compaction.' };
const markerBody = value => JSON.stringify({ error: { message: MARKER + JSON.stringify(value) } });
const metadata = (threadId = THREAD, turnId = 'original') => ({ 'x-codex-turn-metadata': JSON.stringify({ thread_id: threadId, turn_id: turnId, request_kind: 'turn' }) });
const requestBody = { model: 'xingchiapi/model', stream: true, input: [], prompt_cache_key: THREAD, client_metadata: metadata() };
const notification = (method, threadId, rest) => ({ jsonrpc: '2.0', method, params: { threadId, ...rest } });

function harness(t, options = {}) {
  const child = [], parent = [];
  const relay = createCompactionRelay({ ...options, sendToChild: line => child.push(JSON.parse(line)), sendToParent: line => parent.push(JSON.parse(line)) });
  t.after(() => relay.close());
  return {
    child, parent, relay,
    fromParent: message => relay.fromParent(JSON.stringify(message)),
    fromChild: message => relay.fromChild(JSON.stringify(message)),
    external(thread = THREAD, turn = 'original') {
      relay.fromParent(JSON.stringify({ jsonrpc: '2.0', id: 'client-' + thread, method: 'turn/start', params: { threadId: thread, input: [{ type: 'text', text: 'continue existing task' }] } }));
      relay.fromChild(JSON.stringify({ id: 'client-' + thread, result: { turn: { id: turn, status: 'inProgress' } } }));
      relay.fromChild(JSON.stringify(notification('turn/started', thread, { turn: { id: turn, status: 'inProgress' } })));
      return relay.capture(thread, turn);
    },
    fail(thread = THREAD, turn = 'original') {
      relay.fromChild(JSON.stringify(notification('turn/completed', thread, { turn: { id: turn, status: 'failed' } })));
    },
    finishCompact(thread = THREAD, turn = 'compact', ack = true) {
      const rpc = child.findLast(message => message.method === 'thread/compact/start' && message.params.threadId === thread);
      assert.ok(rpc);
      relay.fromChild(JSON.stringify(notification('turn/started', thread, { turn: { id: turn, status: 'inProgress' } })));
      relay.fromChild(JSON.stringify(notification('item/completed', thread, { turnId: turn, item: { id: 'summary', type: 'contextCompaction' } })));
      relay.fromChild(JSON.stringify(notification('turn/completed', thread, { turn: { id: turn, status: 'completed' } })));
      if (ack) relay.fromChild(JSON.stringify({ jsonrpc: '2.0', id: rpc.id, result: {} }));
      return rpc;
    },
    continued(thread = THREAD, turn = 'continued') {
      const rpc = child.findLast(message => message.method === 'turn/start' && message.params.threadId === thread);
      relay.fromChild(JSON.stringify({ id: rpc.id, result: { turn: { id: turn, status: 'inProgress' } } }));
      relay.fromChild(JSON.stringify(notification('turn/started', thread, { turn: { id: turn, status: 'inProgress' } })));
      return relay.capture(thread, turn);
    },
  };
}

test('bridge marker requires exact structured decision, matching explicit provider and thread UUID', () => {
  assert.deepEqual(parseCompactionDecision(markerBody(decision), requestBody), { threadId: THREAD, turnId: 'original', ...decision });
  assert.equal(parseCompactionDecision(markerBody(decision), { ...requestBody, model: 'another/model' }), null);
  assert.equal(parseCompactionDecision(markerBody(decision), { ...requestBody, model: 'group/smart' }), null);
  assert.equal(parseCompactionDecision(markerBody(decision), { ...requestBody, prompt_cache_key: 'not-a-thread' }), null);
  assert.equal(parseCompactionDecision(markerBody(decision), { ...requestBody, stream: false }), null);
  assert.equal(parseCompactionDecision(markerBody(decision), { ...requestBody, client_metadata: {} }), null);
  assert.equal(parseCompactionDecision(markerBody(decision), { ...requestBody, client_metadata: metadata(OTHER) }), null);
  assert.equal(parseCompactionDecision(markerBody(decision), { ...requestBody, client_metadata: { ...metadata(), turn_id: 'different' } }), null);
  assert.equal(parseCompactionDecision(markerBody(decision), { ...requestBody, client_metadata: { 'x-codex-turn-metadata': JSON.stringify({ thread_id: THREAD }) } }), null);
  assert.equal(parseCompactionDecision(JSON.stringify({ error: { message: 'please /compact now' } }), requestBody), null);
  assert.equal(parseCompactionDecision(JSON.stringify({ error: { message: 'quoted ' + MARKER + JSON.stringify(decision) } }), requestBody), null);
  for (const patch of [{ count: -1 }, { count: 79 }, { count: 1.5 }, { compactAt: 0 }, { compactAt: '80' },
    { count: Number.MAX_SAFE_INTEGER + 1 }, { compactAt: Number.MAX_SAFE_INTEGER + 1 }, { reason: '' }, { reason: 1 }, { extra: true }]) {
    assert.equal(parseCompactionDecision(markerBody({ ...decision, ...patch }), requestBody), null, JSON.stringify(patch));
  }
});

test('structured compaction requests never start recursive recovery', () => {
  for (const patch of [
    { metadata: { request_kind: 'compaction' } },
    { metadata: { compaction: {} } },
    { client_metadata: { 'x-codex-turn-metadata': '{"compaction":{}}' } },
    { input: [{ type: 'compaction_trigger' }] },
  ]) assert.equal(parseCompactionDecision(markerBody(decision), { ...requestBody, ...patch }), null);
});

test('relay waits for the original failed turn, actual compaction item, completion and RPC acknowledgement', t => {
  const h = harness(t), token = h.external();
  assert.equal(h.relay.requestCompaction(THREAD, token, decision), true);
  assert.equal(h.child.filter(message => message.method === 'thread/compact/start').length, 0);
  h.fail();
  assert.equal(h.child.filter(message => message.method === 'thread/compact/start').length, 1);
  const rpc = h.finishCompact(THREAD, 'compact', false);
  assert.equal(h.child.filter(message => message.method === 'turn/start').length, 1);
  h.fromChild({ jsonrpc: '2.0', id: rpc.id, result: {} });
  const starts = h.child.filter(message => message.method === 'turn/start');
  assert.equal(starts.length, 2);
  assert.deepEqual(starts[1].params, { threadId: THREAD, input: [] });
  assert.equal(h.parent.some(message => message.id === rpc.id), false);
  assert.equal(h.parent.filter(message => message.method === 'turn/completed').length, 2);
  assert.equal(h.parent.find(message => message.method === 'turn/completed').params.turn.status, 'failed');
  const continuation = starts[1];
  h.fromChild({ jsonrpc: '2.0', id: continuation.id, result: { turn: { id: 'continued', status: 'inProgress' } } });
  assert.equal(h.parent.some(message => message.id === continuation.id), false);
});

test('compact completion without a contextCompaction item never resumes a task', t => {
  const h = harness(t), token = h.external(); h.relay.requestCompaction(THREAD, token, decision); h.fail();
  const rpc = h.child.at(-1);
  h.fromChild({ id: rpc.id, result: {} });
  h.fromChild(notification('turn/started', THREAD, { turn: { id: 'compact', status: 'inProgress' } }));
  h.fromChild(notification('turn/completed', THREAD, { turn: { id: 'compact', status: 'completed' } }));
  assert.equal(h.child.filter(message => message.method === 'turn/start').length, 1);
});

test('each thread has at most one pending recovery and stale request generations are ignored', t => {
  const h = harness(t), token = h.external();
  assert.equal(h.relay.requestCompaction(THREAD, token, decision), true);
  assert.equal(h.relay.requestCompaction(THREAD, token, decision), false);
  h.external(THREAD, 'new');
  assert.equal(h.relay.requestCompaction(THREAD, token, decision), false);
  h.fail(THREAD, 'original');
  assert.equal(h.child.some(message => message.method === 'thread/compact/start'), false);
});

for (const method of ['turn/start', 'turn/steer', 'turn/interrupt', 'thread/unload', 'thread/archive', 'thread/close']) {
  test(method + ' cancels recovery before auto-continuation even if the compact RPC replies later', t => {
    const h = harness(t), token = h.external(); h.relay.requestCompaction(THREAD, token, decision); h.fail();
    const rpc = h.finishCompact(THREAD, 'compact', false);
    h.fromParent({ id: 'user-action', method, params: { threadId: THREAD, turnId: 'compact', input: [] } });
    h.fromChild({ id: rpc.id, result: {} });
    assert.equal(h.child.filter(message => message.method === 'turn/start').length, method === 'turn/start' ? 2 : 1);
    assert.equal(h.parent.some(message => message.id === rpc.id), false);
  });
}

test('summary failure or internal RPC refusal stops recovery without retries', t => {
  for (const rpcFailure of [true, false]) {
    const h = harness(t), token = h.external(); h.relay.requestCompaction(THREAD, token, decision); h.fail();
    const rpc = h.child.at(-1);
    if (rpcFailure) h.fromChild({ id: rpc.id, error: { code: -32600, message: 'not supported' } });
    else {
      h.fromChild({ id: rpc.id, result: {} });
      h.fromChild(notification('turn/started', THREAD, { turn: { id: 'compact', status: 'inProgress' } }));
      h.fromChild(notification('turn/completed', THREAD, { turn: { id: 'compact', status: 'failed' } }));
    }
    assert.equal(h.child.filter(message => message.method === 'thread/compact/start').length, 1);
    assert.equal(h.child.filter(message => message.method === 'turn/start').length, 1);
    assert.equal(h.relay.requestCompaction(THREAD, token, decision), false);
  }
});

test('known runtime subagents that cannot accept direct input are never compacted', t => {
  const h = harness(t);
  h.fromChild({ id: 'thread-result', result: { thread: { id: THREAD, canAcceptDirectInput: false } } });
  const token = h.external();
  assert.equal(h.relay.requestCompaction(THREAD, token, decision), false);
  h.fail();
  assert.equal(h.child.some(message => message.method === 'thread/compact/start'), false);
});

test('a compaction that does not reduce estimated history cannot loop automatically', t => {
  const h = harness(t), token = h.external(); h.relay.requestCompaction(THREAD, token, decision); h.fail(); h.finishCompact();
  const continued = h.continued();
  assert.equal(h.relay.observeRequest(THREAD, continued, 80), false);
  assert.equal(h.relay.requestCompaction(THREAD, continued, decision), false);
  assert.equal(h.relay.capture(THREAD, 'continued'), undefined);
  const shrunk = harness(t), original = shrunk.external();
  shrunk.relay.requestCompaction(THREAD, original, decision); shrunk.fail(); shrunk.finishCompact();
  const newToken = shrunk.continued();
  assert.equal(shrunk.relay.observeRequest(THREAD, newToken, 0), true);
  assert.equal(shrunk.relay.requestCompaction(THREAD, newToken, decision), true);
});

test('an old completion cannot erase a newly requested turn and rejected starts cannot authorize recovery', t => {
  const h = harness(t); h.external();
  h.fromParent({ id: 'new-start', method: 'turn/start', params: { threadId: THREAD, input: [] } });
  const token = h.relay.capture(THREAD, 'original');
  h.fail(THREAD, 'original');
  assert.equal(h.relay.capture(THREAD, 'original'), token);
  assert.equal(h.relay.requestCompaction(THREAD, token, decision), false);
  h.fromChild({ id: 'new-start', error: { code: -32600, message: 'turn is still running' } });
  assert.equal(h.relay.capture(THREAD, 'original'), undefined);
});

test('the overall recovery deadline still cancels after the compact RPC was acknowledged', t => {
  const timers = [];
  const h = harness(t, {
    setTimer(callback) { const timer = { callback, cleared: false }; timers.push(timer); return timer; },
    clearTimer(timer) { if (timer) timer.cleared = true; },
  });
  const token = h.external();
  h.relay.requestCompaction(THREAD, token, decision);
  h.fail();
  const compact = h.child.at(-1);
  h.fromChild({ id: compact.id, result: {} });
  assert.equal(timers[0].cleared, false);
  assert.equal(timers[1].cleared, true);
  timers[0].callback();
  h.fromChild(notification('turn/started', THREAD, { turn: { id: 'compact', status: 'inProgress' } }));
  h.fromChild(notification('item/completed', THREAD, { turnId: 'compact', item: { type: 'contextCompaction' } }));
  h.fromChild(notification('turn/completed', THREAD, { turn: { id: 'compact', status: 'completed' } }));
  assert.equal(h.child.filter(message => message.method === 'turn/start').length, 1);
  assert.equal(h.relay.capture(THREAD, 'original'), undefined);
});

test('simultaneous threads recover separately and preserve client request IDs', t => {
  const h = harness(t);
  const first = h.external(THREAD), second = h.external(OTHER);
  h.relay.requestCompaction(THREAD, first, decision); h.relay.requestCompaction(OTHER, second, decision);
  h.fail(THREAD); h.fail(OTHER); h.finishCompact(OTHER, 'compact-other');
  assert.equal(h.child.filter(message => message.method === 'turn/start' && message.params.threadId === THREAD).length, 1);
  assert.equal(h.child.filter(message => message.method === 'turn/start' && message.params.threadId === OTHER).length, 2);
  const reply = { id: 'client-' + THREAD, result: { turn: { id: 'original' } } };
  h.fromChild(reply);
  assert.deepEqual(h.parent.at(-1), reply);
});

async function listening(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('HTTP proxy preserves the real marker 400 and credentials while authorizing its active thread', async t => {
  const observations = [], captures = [];
  const encoded = markerBody(decision);
  const gateway = await listening(t, async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    observations.push({ url: req.url, authorization: req.headers.authorization, body: Buffer.concat(chunks).toString(), auto: req.headers['x-magpie-auto-compaction'] });
    res.writeHead(400, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(encoded) }).end(encoded);
  });
  const proxy = await createBridgeProxy({ gatewayUrl: gateway + '/v1', relay: {
    capture: threadId => threadId === THREAD ? 7 : undefined,
    requestCompaction: (...args) => captures.push(args),
  } });
  t.after(() => proxy.close());
  const response = await fetch(proxy.baseUrl + '/responses?source=test', { method: 'POST', headers: { authorization: 'Bearer local-test', 'x-magpie-auto-compaction': 'untrusted' }, body: JSON.stringify(requestBody) });
  assert.equal(response.status, 400);
  assert.equal(await response.text(), encoded);
  assert.equal(observations[0].url, '/v1/responses?source=test');
  assert.equal(observations[0].authorization, 'Bearer local-test');
  assert.equal(observations[0].auto, undefined);
  assert.deepEqual(JSON.parse(observations[0].body), requestBody);
  assert.deepEqual(captures, [[THREAD, 7, { threadId: THREAD, turnId: 'original', ...decision }]]);
});

test('HTTP proxy ignores unknown threads, non-400 replies, compaction calls and oversized decisions', async t => {
  for (const scenario of ['unknown', 'success', 'compaction', 'large', 'ordinary-error']) {
    const captures = [];
    const text = scenario === 'large' ? markerBody({ ...decision, reason: 'x'.repeat(140000) }) : scenario === 'ordinary-error' ? '{"error":{"message":"context_length_exceeded; /compact"}}' : markerBody(decision);
    const gateway = await listening(t, (req, res) => { req.resume(); res.writeHead(scenario === 'success' ? 200 : 400, { 'content-type': 'application/json' }).end(text); });
    const proxy = await createBridgeProxy({ gatewayUrl: gateway + '/v1', relay: {
      capture: () => scenario === 'unknown' ? undefined : 1,
      requestCompaction: (...args) => captures.push(args),
    } });
    t.after(() => proxy.close());
    const body = scenario === 'compaction' ? { ...requestBody, metadata: { request_kind: 'compaction' } } : requestBody;
    const response = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(await response.text(), text);
    assert.equal(captures.length, 0, scenario);
  }
});

test('post-compaction history must shrink before an actual gateway request can be sent', async t => {
  for (const scenario of ['unchanged', 'incremental-unknown', 'shrunk']) {
    const h = harness(t), token = h.external();
    h.relay.requestCompaction(THREAD, token, decision); h.fail(); h.finishCompact();
    h.continued();
    let forwarded = 0;
    const gateway = await listening(t, (req, res) => { forwarded++; req.resume(); res.writeHead(200).end('accepted'); });
    const proxy = await createBridgeProxy({ gatewayUrl: gateway + '/v1', relay: h.relay });
    t.after(() => proxy.close());
    const body = { ...requestBody, input: [], client_metadata: metadata(THREAD, 'continued') };
    if (scenario === 'unchanged') {
      for (let i = 0; i < 80; i++) body.input.push({ role: 'user', content: 'question' }, { role: 'assistant', content: 'reply' });
    } else if (scenario === 'incremental-unknown') body.previous_response_id = 'unresolved';
    else body.input.push({ role: 'user', content: 'existing summary and pending request' });
    for (let attempt = 0; attempt < (scenario === 'shrunk' ? 1 : 2); attempt++) {
      const response = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify(body) });
      const text = await response.text();
      if (scenario === 'shrunk') {
        assert.equal(response.status, 200);
        assert.equal(forwarded, 1);
      } else {
        assert.equal(response.status, 400);
        assert.equal(forwarded, 0);
        assert.match(text, /No provider request was sent/);
        assert.equal(h.relay.capture(THREAD, 'continued'), undefined);
      }
    }
  }
});

test('an automatic HTTP arriving before the native turn/start reply fails closed and stays tombstoned', async t => {
  for (const count of [0, 80]) {
    const h = harness(t), token = h.external();
    h.relay.requestCompaction(THREAD, token, decision); h.fail(); h.finishCompact();
    let forwarded = 0;
    const gateway = await listening(t, (req, res) => { forwarded++; req.resume(); res.end('accepted'); });
    const proxy = await createBridgeProxy({ gatewayUrl: gateway + '/v1', relay: h.relay });
    t.after(() => proxy.close());
    const body = { ...requestBody, input: [], client_metadata: metadata(THREAD, 'unbound-automatic') };
    for (let i = 0; i < count; i++) body.input.push({ role: 'user', content: 'question' }, { role: 'assistant', content: 'reply' });
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify(body) });
      assert.equal(response.status, 400);
      assert.match(await response.text(), /No provider request was sent/);
    }
    assert.equal(h.continued(THREAD, 'unbound-automatic'), undefined);
    const late = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(late.status, 400); await late.text();
    assert.equal(forwarded, 0);
    assert.equal(h.child.filter(message => message.method === 'turn/start').length, 2);
  }
});

test('unidentified automatic HTTP stays paused while a fresh user turn can proceed', async t => {
  const h = harness(t), token = h.external();
  h.relay.requestCompaction(THREAD, token, decision); h.fail(); h.finishCompact(); h.continued();
  let forwarded = 0;
  const gateway = await listening(t, (req, res) => { forwarded++; req.resume(); res.end('accepted'); });
  const proxy = await createBridgeProxy({ gatewayUrl: gateway + '/v1', relay: h.relay });
  t.after(() => proxy.close());
  const body = { ...requestBody, client_metadata: {} };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 400); await response.text();
  }
  assert.equal(forwarded, 0);
  h.external(THREAD, 'fresh-user-turn');
  const response = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify({ ...requestBody, client_metadata: metadata(THREAD, 'fresh-user-turn') }) });
  assert.equal(response.status, 200); await response.text();
  assert.equal(forwarded, 1);
});

test('cancelled or timed-out automatic native turns cannot replay HTTP or block a newly bound user turn', async t => {
  for (const scenario of ['cancel-unbound', 'cancel-bound', 'timeout-unbound', 'timeout-bound']) {
    const timers = [];
    const h = harness(t, {
      setTimer(callback) { const timer = { callback }; timers.push(timer); return timer; },
      clearTimer() {},
    });
    const token = h.external();
    h.relay.requestCompaction(THREAD, token, decision); h.fail(); h.finishCompact();
    if (scenario.endsWith('-bound')) h.continued();
    if (scenario.startsWith('cancel')) h.fromParent({ id: 'stop', method: 'turn/interrupt', params: { threadId: THREAD } });
    else timers.at(-1).callback();
    h.external(THREAD, 'fresh-user-turn');
    let forwarded = 0;
    const gateway = await listening(t, (req, res) => { forwarded++; req.resume(); res.end('accepted'); });
    const proxy = await createBridgeProxy({ gatewayUrl: gateway + '/v1', relay: h.relay });
    t.after(() => proxy.close());
    const body = { ...requestBody, client_metadata: metadata(THREAD, 'continued') };
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify(body) });
      assert.equal(response.status, 400, scenario); await response.text();
    }
    if (scenario.endsWith('-unbound')) {
      const automatic = h.child.findLast(message => String(message.id).startsWith('__magpie_turn_guard_') && message.method === 'turn/start');
      h.fromChild({ id: automatic.id, result: { turn: { id: 'continued', status: 'inProgress' } } });
      h.fromChild(notification('turn/started', THREAD, { turn: { id: 'continued', status: 'inProgress' } }));
      const late = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify(body) });
      assert.equal(late.status, 400, scenario); await late.text();
    }
    assert.equal(forwarded, 0, scenario);
    const fresh = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify({ ...requestBody, client_metadata: metadata(THREAD, 'fresh-user-turn') }) });
    assert.equal(fresh.status, 200, scenario); await fresh.text();
    assert.equal(forwarded, 1, scenario);
    assert.notEqual(h.relay.capture(THREAD, 'fresh-user-turn'), undefined);
  }
});

test('an automatic native turn that fails after its shrink check remains tombstoned', async t => {
  const h = harness(t), token = h.external();
  h.relay.requestCompaction(THREAD, token, decision); h.fail(); h.finishCompact(); h.continued();
  let forwarded = 0;
  const gateway = await listening(t, (req, res) => { forwarded++; req.resume(); res.end('accepted'); });
  const proxy = await createBridgeProxy({ gatewayUrl: gateway + '/v1', relay: h.relay });
  t.after(() => proxy.close());
  const body = { ...requestBody, client_metadata: metadata(THREAD, 'continued') };
  const initial = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify(body) });
  assert.equal(initial.status, 200); await initial.text();
  h.fail(THREAD, 'continued');
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify(body) });
    assert.equal(response.status, 400); await response.text();
  }
  assert.equal(forwarded, 1);
});

test('automatic failure before the native start reply tombstones its ID without changing a newer generation', async t => {
  for (const superseded of [false, true]) {
    const h = harness(t), token = h.external();
    h.relay.requestCompaction(THREAD, token, decision); h.fail(); h.finishCompact();
    const automatic = h.child.at(-1);
    h.fail(THREAD, 'failed-before-reply');
    if (superseded) h.external(THREAD, 'fresh-user-turn');
    h.fromChild({ id: automatic.id, result: { turn: { id: 'failed-before-reply', status: 'inProgress' } } });
    h.fromChild(notification('turn/started', THREAD, { turn: { id: 'failed-before-reply', status: 'inProgress' } }));
    assert.equal(h.relay.capture(THREAD, 'failed-before-reply'), undefined);
    let forwarded = 0;
    const gateway = await listening(t, (req, res) => { forwarded++; req.resume(); res.end('accepted'); });
    const proxy = await createBridgeProxy({ gatewayUrl: gateway + '/v1', relay: h.relay });
    t.after(() => proxy.close());
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify({ ...requestBody, client_metadata: metadata(THREAD, 'failed-before-reply') }) });
      assert.equal(response.status, 400); await response.text();
    }
    assert.equal(forwarded, 0);
    if (!superseded) h.external(THREAD, 'fresh-user-turn');
    assert.notEqual(h.relay.capture(THREAD, 'fresh-user-turn'), undefined);
    const fresh = await fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify({ ...requestBody, client_metadata: metadata(THREAD, 'fresh-user-turn') }) });
    assert.equal(fresh.status, 200); await fresh.text();
    assert.equal(forwarded, 1);
  }
});

test('old native HTTP never acquires a newer user generation or authorizes its recovery', async t => {
  for (const timing of ['request-before-new-turn', 'request-after-new-turn']) {
    const h = harness(t); h.external();
    let received;
    const arrived = new Promise(resolve => { received = resolve; });
    let release;
    const gateway = await listening(t, (req, res) => {
      req.resume(); received();
      release = () => res.writeHead(400, { 'content-type': 'application/json' }).end(markerBody(decision));
    });
    const proxy = await createBridgeProxy({ gatewayUrl: gateway + '/v1', relay: h.relay });
    t.after(() => proxy.close());
    if (timing === 'request-after-new-turn') h.external(THREAD, 'fresh-user-turn');
    const responsePromise = fetch(proxy.baseUrl + '/responses', { method: 'POST', body: JSON.stringify(requestBody) });
    await arrived;
    if (timing === 'request-before-new-turn') h.external(THREAD, 'fresh-user-turn');
    h.fromChild(notification('turn/started', THREAD, { turn: { id: 'original', status: 'inProgress' } }));
    release();
    const response = await responsePromise;
    assert.equal(response.status, 400); await response.text();
    assert.equal(h.relay.capture(THREAD, 'original'), undefined);
    assert.notEqual(h.relay.capture(THREAD, 'fresh-user-turn'), undefined);
    h.fail(THREAD, 'fresh-user-turn');
    assert.equal(h.child.filter(message => message.method === 'thread/compact/start').length, 0, timing);
  }
});

test('only actual stdio app-server sessions use the relay', () => {
  assert.equal(isAppServerSession(['app-server']), true);
  assert.equal(isAppServerSession(['-c', 'model="test"', 'app-server', '--listen', 'stdio://']), true);
  assert.equal(isAppServerSession(['--config=model="test"', '--enable', 'feature', '--strict-config', 'app-server', '--stdio']), true);
  assert.equal(isAppServerSession(['-cmodel="test"', 'app-server', '--listen=stdio://']), true);
  for (const args of [['exec', 'task'], ['--version'], ['app-server', '--help'], ['app-server', 'daemon'],
    ['exec', 'app-server'], ['-c', 'model="test"', 'exec', 'app-server'], ['--', 'app-server'],
    ['--config', 'app-server'], ['--unknown', 'app-server'], ['--help', 'app-server'],
    ['app-server', 'generate-json-schema'], ['app-server', '--listen=ws://127.0.0.1:1234'], ['app-server', '--listen', 'unix://']]) {
    assert.equal(isAppServerSession(args), false, args.join(' '));
  }
});

test('non-app-server commands delegate unchanged and restore the original runtime binary', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'turn-guard-delegate-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const binary = path.join(dir, 'original-codex'), output = path.join(dir, 'args.json');
  await writeFile(binary, `#!${process.execPath}\nimport fs from 'node:fs'; fs.writeFileSync(process.env.TEST_BRIDGE_OUTPUT, JSON.stringify({args:process.argv.slice(2),runtime:process.env.CODEX_APP_RUNTIME_CLI_PATH})); process.exit(7);\n`);
  await chmod(binary, 0o700);
  const args = ['exec', '--json', 'literal $() and spaces'];
  assert.equal(await runBridge(args, { ...process.env, MAGPIE_TURN_GUARD_CODEX: binary, TEST_BRIDGE_OUTPUT: output, CODEX_APP_RUNTIME_CLI_PATH: '/wrong-wrapper' }), 7);
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), { args, runtime: await realpath(binary) });
});
