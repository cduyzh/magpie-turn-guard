import { mkdtemp, mkdir, readFile, realpath, rm, copyFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

// Opt-in real Codex-engine integration. Both Magpie and Codex use isolated
// configuration; the provider is an in-process scripted HTTP server.
const root = fileURLToPath(new URL('../', import.meta.url));
const suppliedSource = process.env.MAGPIE_SOURCE || process.argv[2];
const suppliedCodex = process.env.MAGPIE_TURN_GUARD_CODEX || process.env.CODEX_BIN;
if (!suppliedSource || !suppliedCodex) {
  console.error('Usage: MAGPIE_SOURCE=/path/to/magpie MAGPIE_TURN_GUARD_CODEX=/path/to/codex node scripts/test-codex.mjs');
  process.exit(2);
}
const source = await realpath(suppliedSource);
const codex = await realpath(suppliedCodex);
const evidence = process.env.MAGPIE_TURN_GUARD_EVIDENCE && path.resolve(process.env.MAGPIE_TURN_GUARD_EVIDENCE);
const fingerprint = async file => createHash('sha256').update(await readFile(path.join(root, file))).digest('hex');
let evidenceContext;
if (evidence) {
  await mkdir(evidence, { recursive: true });
  const versionRead = spawnSync(codex, ['--version'], { encoding: 'utf8' });
  if (versionRead.error) throw versionRead.error;
  if (versionRead.status !== 0) throw new Error(`Cannot read Codex version: ${versionRead.stderr}`);
  const revisionRead = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' });
  const sourceStatus = spawnSync('git', ['status', '--porcelain'], { cwd: source, encoding: 'utf8' });
  if (revisionRead.error || sourceStatus.error || revisionRead.status !== 0 || sourceStatus.status !== 0) {
    throw new Error('Cannot identify the tested Magpie source revision');
  }
  evidenceContext = { startedAt: new Date().toISOString(), codex, codexVersion: versionRead.stdout.trim(),
    magpieSource: source, magpieRevision: revisionRead.stdout.trim(), magpieWorktreeDirty: sourceStatus.stdout.trim() !== '',
    bridgeSha256: await fingerprint('scripts/codex-bridge.mjs'), pluginSha256: await fingerprint('src/index.js'),
    node: process.version, isolatedConfiguration: true, scriptedUpstream: true };
  await writeFile(path.join(evidence, 'environment.json'), JSON.stringify(evidenceContext, null, 2) + '\n');
}
const mod = await readFile(path.join(source, 'go.mod'), 'utf8');
const version = mod.match(/^go\s+(\S+)/m)?.[1];
if (!/^module github\.com\/yetone\/magpie\s*$/m.test(mod) || !version) throw new Error('Not a Magpie source checkout');
const cacheRead = spawnSync('go', ['env', '-json', 'GOPATH', 'GOMODCACHE', 'GOCACHE'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
if (cacheRead.error) throw cacheRead.error;
if (cacheRead.status !== 0) process.exit(cacheRead.status || 1);
const caches = JSON.parse(cacheRead.stdout);
const temp = await mkdtemp(path.join(tmpdir(), 'magpie-codex-e2e-'));
let status = 1;
try {
  const home = path.join(temp, 'home');
  const config = path.join(temp, 'config');
  await mkdir(home);
  await mkdir(config);
  await writeFile(path.join(temp, 'go.mod'), [
    'module github.com/yetone/magpie/turn-guard-codex-harness', '', `go ${version}`, '',
    'require github.com/yetone/magpie v0.0.0', '',
    `replace github.com/yetone/magpie => ${JSON.stringify(source)}`, '',
  ].join('\n'));
  await copyFile(path.join(root, 'test/codex-harness/codex_test.go'), path.join(temp, 'codex_test.go'));
  const run = spawnSync('go', ['test', '-tags', 'nogui', '-mod=mod', '-count=1', '-v', './...'], {
    cwd: temp,
    env: { ...process.env, ...caches, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: config,
      XDG_CACHE_HOME: path.join(temp, 'cache'), GOWORK: 'off', MAGPIE_TURN_GUARD_ROOT: root,
      MAGPIE_TURN_GUARD_CODEX: codex, MAGPIE_TURN_GUARD_NODE: process.execPath,
      ...(evidence && { MAGPIE_TURN_GUARD_EVIDENCE: evidence }) },
    stdio: 'inherit',
  });
  if (run.error) throw run.error;
  status = run.status || (run.signal ? 1 : 0);
} finally {
  await rm(temp, { recursive: true, force: true });
  if (evidence) {
    const bridgeSha256After = await fingerprint('scripts/codex-bridge.mjs');
    const pluginSha256After = await fingerprint('src/index.js');
    const sourcesStableDuringRun = bridgeSha256After === evidenceContext.bridgeSha256 && pluginSha256After === evidenceContext.pluginSha256;
    if (!sourcesStableDuringRun) {
      console.error('Bridge or plugin source changed during the integration run; repeat after edits settle.');
      status = 1;
    }
    await writeFile(path.join(evidence, 'environment.json'), JSON.stringify({ ...evidenceContext, completedAt: new Date().toISOString(),
      exitStatus: status, sourcesStableDuringRun, bridgeSha256After, pluginSha256After }, null, 2) + '\n');
  }
}
process.exitCode = status;
