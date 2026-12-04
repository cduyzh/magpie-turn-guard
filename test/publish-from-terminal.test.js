import assert from 'node:assert/strict';
import test from 'node:test';
import { assertUnpublished, matchingRuns, parseArguments, validatePackage } from '../scripts/publish-from-terminal.mjs';

test('publisher requires an explicit canonical release tag and rejects ambiguous arguments', () => {
  assert.deepEqual(parseArguments([]), { help: true });
  assert.deepEqual(parseArguments(['--help']), { help: true });
  assert.deepEqual(parseArguments(['v0.2.2']), { tag: 'v0.2.2', prepare: false, noWait: false });
  assert.deepEqual(parseArguments(['v1.0.0-rc.1', '--prepare']), { tag: 'v1.0.0-rc.1', prepare: true, noWait: false });
  for (const args of [
    ['--prepare'], ['main'], ['0.2.2'], ['v01.2.2'], ['v1.0.0-01'], ['v1.0.0+build'],
    ['v0.2.2', 'v0.2.3'], ['v0.2.2', '--unknown'], ['v0.2.2', '--prepare', '--prepare'],
    ['v0.2.2', '--no-wait', '--no-wait'], ['v0.2.2', '--prepare', '--no-wait'],
  ]) assert.throws(() => parseArguments(args), undefined, JSON.stringify(args));
});

test('publisher rejects a tag/package mismatch and a different package identity', () => {
  const pkg = { name: 'magpie-turn-guard', version: '0.2.2', repository: { url: 'https://github.com/cduyzh/magpie-turn-guard.git' } };
  assert.doesNotThrow(() => validatePackage(pkg, 'v0.2.2'));
  assert.throws(() => validatePackage(pkg, 'v0.2.3'), /版本不一致/);
  assert.throws(() => validatePackage({ ...pkg, name: 'another-package' }, 'v0.2.2'));
  assert.throws(() => validatePackage({ ...pkg, repository: { url: 'https://github.com/someone/fork.git' } }, 'v0.2.2'));
});

test('an existing npm version stops before dispatch and uses the official registry', async () => {
  let requested;
  await assert.rejects(assertUnpublished('0.2.1', async url => {
    requested = url;
    return { status: 200 };
  }), /已在 npm 发布，拒绝重复调度/);
  assert.equal(requested, 'https://registry.npmjs.org/magpie-turn-guard/0.2.1');
});

test('only an explicit npm 404 permits dispatch preparation', async () => {
  await assert.doesNotReject(assertUnpublished('0.2.2', async () => ({ status: 404 })));
  for (const status of [401, 403, 429, 500, 503]) {
    await assert.rejects(assertUnpublished('0.2.2', async () => ({ status })), /发布已停止/);
  }
  await assert.rejects(assertUnpublished('0.2.2', async () => { throw new Error('network unavailable'); }), /network unavailable/);
});

test('concurrent runs are identified by the unique request, workflow, event and branch', () => {
  const title = 'npm publish v0.2.2 [12345678-1234-1234-1234-123456789abc]';
  const candidate = { id: 1, display_title: title, workflow_id: 42, event: 'workflow_dispatch', head_branch: 'main', created_at: '2026-12-04T01:00:01Z' };
  const others = [
    { ...candidate, id: 2, display_title: 'npm publish v0.2.2 [another-request]' },
    { ...candidate, id: 3, workflow_id: 43 },
    { ...candidate, id: 4, event: 'push' },
    { ...candidate, id: 5, head_branch: 'another-branch' },
    { ...candidate, id: 6, created_at: '2026-12-04T00:00:00Z' },
  ];
  const context = { title, workflowId: 42, earliest: Date.parse('2026-12-04T01:00:00Z') };
  assert.deepEqual(matchingRuns([...others, candidate], context), [candidate]);
  assert.deepEqual(matchingRuns(others, context), []);
});
