import { mkdtemp, mkdir, readFile, realpath, rm, copyFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

// Run the published package through Magpie's actual Go/JavaScript middleware
// engine. The replacement and all generated Go files live in a temporary module;
// neither Magpie's checkout nor the user's live configuration is edited.
const root = fileURLToPath(new URL('../', import.meta.url));
const suppliedSource = process.env.MAGPIE_SOURCE || process.argv[2];
if (!suppliedSource) {
  console.error('Usage: MAGPIE_SOURCE=/path/to/magpie node scripts/test-magpie.mjs');
  process.exit(2);
}

const source = await realpath(suppliedSource);
const sourceMod = await readFile(path.join(source, 'go.mod'), 'utf8');
if (!/^module github\.com\/yetone\/magpie\s*$/m.test(sourceMod)) {
  throw new Error('MAGPIE_SOURCE must name a Magpie source checkout.');
}
const goVersion = sourceMod.match(/^go\s+(\S+)/m)?.[1];
if (!goVersion) throw new Error('Magpie go.mod does not declare a Go version.');

// Keep Go's ordinary module/build caches so repeated integration runs are fast.
// HOME/XDG_CONFIG_HOME themselves are isolated before any Magpie code runs.
const cacheRead = spawnSync('go', ['env', '-json', 'GOMODCACHE', 'GOCACHE'], {
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'inherit'],
});
if (cacheRead.error) throw cacheRead.error;
if (cacheRead.status !== 0) process.exit(cacheRead.status || 1);
const caches = JSON.parse(cacheRead.stdout);
const temp = await mkdtemp(path.join(tmpdir(), 'magpie-turn-guard-'));
let status = 1;
try {
  const home = path.join(temp, 'home');
  const config = path.join(temp, 'config');
  await mkdir(home);
  await mkdir(config);
  await writeFile(path.join(temp, 'go.mod'), [
    'module github.com/yetone/magpie/turn-guard-harness',
    '',
    `go ${goVersion}`,
    '',
    'require github.com/yetone/magpie v0.0.0',
    '',
    `replace github.com/yetone/magpie => ${JSON.stringify(source)}`,
    '',
  ].join('\n'));
  await copyFile(path.join(root, 'test/magpie-harness/middleware_test.go'), path.join(temp, 'middleware_test.go'));
  const result = spawnSync('go', ['test', '-tags', 'nogui', '-mod=mod', '-count=1', '-v', './...'], {
    cwd: temp,
    env: {
      ...process.env,
      ...caches,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: config,
      XDG_CACHE_HOME: path.join(temp, 'cache'),
      GOWORK: 'off',
      MAGPIE_TURN_GUARD_ROOT: root,
    },
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  status = result.status || (result.signal ? 1 : 0);
} finally {
  await rm(temp, { recursive: true, force: true });
}
process.exitCode = status;
