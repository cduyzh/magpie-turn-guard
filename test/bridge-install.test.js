import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { autoOptions, installBridge, launchBridge } from '../scripts/install-codex-bridge.mjs';

test('enabling the bridge preserves other provider rules and existing options', () => {
  const options = { language: 'en', providers: { xingchiapi: { warnAt: 75, stopAt: 90 }, another: { warnAt: 50, stopAt: 65 } } };
  const before = structuredClone(options), result = autoOptions(options);
  assert.deepEqual(options, before);
  assert.equal(result.compactionBridge, 'codex-stdio-v1');
  assert.deepEqual(result.providers.another, options.providers.another);
  assert.deepEqual(result.providers.xingchiapi, { warnAt: 75, stopAt: 90, compactAt: 80 });
  assert.throws(() => autoOptions({ enabled: false }));
  assert.throws(() => autoOptions({ providers: { xingchiapi: false } }));
  assert.throws(() => autoOptions({ providers: { xingchiapi: { stopAt: 1 } } }));
});

test('installer creates executable launchers, preserves unrelated files, and never launches the app', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'turn-guard-install-'));
  try {
    const binDir = path.join(temp, 'bin'), stateDir = path.join(temp, 'state');
    const result = await installBridge({ binDir, stateDir, codex: process.execPath, app: '/tmp/Codex.app' });
    assert.match(await readFile(result.wrapper, 'utf8'), /MAGPIE_TURN_GUARD_CODEX/);
    assert.match(await readFile(result.launcher, 'utf8'), /launchBridge/);
    assert.equal(JSON.parse(await readFile(result.manifest, 'utf8')).wrapper, result.wrapper);
    assert.equal((await stat(result.wrapper)).mode & 0o777, 0o700);
    assert.equal((await stat(result.launcher)).mode & 0o777, 0o700);
    assert.equal((await stat(result.manifest)).mode & 0o777, 0o600);
    await installBridge({ binDir, stateDir, codex: process.execPath });
    await writeFile(result.wrapper, 'user-owned-file');
    await assert.rejects(installBridge({ binDir, stateDir, codex: process.execPath }), /Refusing to replace/);
    assert.equal(await readFile(result.wrapper, 'utf8'), 'user-owned-file');
  } finally { await rm(temp, { recursive: true, force: true }); }
});

for (const kind of ['unrelated JSON', 'malformed JSON', 'symlink']) {
  test(`installer rejects an existing ${kind} manifest before replacing either launcher`, async t => {
    const temp = await mkdtemp(path.join(tmpdir(), 'turn-guard-install-'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const options = { binDir: path.join(temp, 'bin'), stateDir: path.join(temp, 'state'), codex: process.execPath };
    const installed = await installBridge(options);
    const wrapper = await readFile(installed.wrapper, 'utf8') + '// Keep the existing wrapper until every target passes preflight.\n';
    const launcher = await readFile(installed.launcher, 'utf8') + '// Keep the existing launcher until every target passes preflight.\n';
    await writeFile(installed.wrapper, wrapper);
    await writeFile(installed.launcher, launcher);
    const content = kind === 'malformed JSON' ? '{"user"' : '{"user":"owned"}\n';
    let target;
    if (kind === 'symlink') {
      target = path.join(temp, 'user-config.json');
      await writeFile(target, content);
      await rm(installed.manifest);
      await symlink(target, installed.manifest);
    } else await writeFile(installed.manifest, content);

    await assert.rejects(installBridge(options), /Refusing to replace/);
    assert.equal(await readFile(installed.wrapper, 'utf8'), wrapper);
    assert.equal(await readFile(installed.launcher, 'utf8'), launcher);
    assert.equal(await readFile(installed.manifest, 'utf8'), content);
    if (target) {
      assert.equal(await readlink(installed.manifest), target);
      assert.equal(await readFile(target, 'utf8'), content);
    }
  });
}

function captureLauncherMessages(t) {
  const messages = [];
  // Node 22 can misread non-ASCII stdout as test-runner frames (nodejs/node#65934).
  // Capture the launcher's messages for assertions instead of writing to that pipe.
  t.mock.method(console, 'log', message => messages.push(message));
  return messages;
}

async function launcherFixture(t) {
  const messages = captureLauncherMessages(t);
  const temp = await mkdtemp(path.join(tmpdir(), 'turn-guard-launch-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const configDir = path.join(temp, 'magpie');
  const sourceDir = path.join(configDir, 'plugins/node_modules/magpie-turn-guard/src');
  await mkdir(sourceDir, { recursive: true });
  await writeFile(path.join(sourceDir, 'index.js'), 'const marker="[magpie-turn-guard:compact:v1]";');
  const original = { language: 'zh-CN', providers: { xingchiapi: { warnAt: 80, stopAt: 90 }, another: { warnAt: 50 } } };
  const list = { plugins: [{ spec: 'github:cduyzh/magpie-turn-guard#v0.2.0', options: structuredClone(original) }, { spec: 'untouched', options: { preserve: true } }] };
  const pluginFile = path.join(configDir, 'plugins.json');
  const save = () => writeFileSync(pluginFile, JSON.stringify(list));
  save();
  const manifest = path.join(temp, 'install.json');
  await writeFile(manifest, JSON.stringify({ app: '/Applications/ChatGPT.app', configDir, magpie: '/test/magpie', wrapper: '/test/wrapper' }));
  const calls = [];
  let openStatus = 0;
  const run = (command, args) => {
    calls.push([command, args]);
    if (command === '/test/magpie') {
      if (args[3] === 'off') delete list.plugins[0].options;
      else list.plugins[0].options = JSON.parse(args[3]);
      save();
    }
    return { status: command === '/usr/bin/pgrep' ? 1 : command === '/usr/bin/open' ? openStatus : 0 };
  };
  return { manifest, original, list, calls, save, run, messages,
    backup: () => readFile(path.join(temp, 'options-before-auto-compact.json'), 'utf8'),
    setOpenStatus: value => { openStatus = value; },
  };
}

test('a saved backup permits enabling again after restore without replacing the original backup', async t => {
  const h = await launcherFixture(t);
  await launchBridge(h.manifest, { platform: 'darwin', run: h.run });
  const applied = structuredClone(h.list.plugins[0].options), backup = await h.backup();
  await launchBridge(h.manifest, { platform: 'darwin', run: h.run, restore: true });
  assert.deepEqual(h.list.plugins[0].options, h.original);
  const savedCalls = h.calls.length;
  await launchBridge(h.manifest, { platform: 'darwin', run: h.run, restore: true });
  assert.equal(h.calls.slice(savedCalls).some(([command]) => command === '/test/magpie'), false);
  await launchBridge(h.manifest, { platform: 'darwin', run: h.run });
  await launchBridge(h.manifest, { platform: 'darwin', run: h.run });
  assert.deepEqual(h.list.plugins[0].options, applied);
  assert.equal(await h.backup(), backup);
  assert.deepEqual(h.list.plugins[1], { spec: 'untouched', options: { preserve: true } });
  assert.deepEqual(h.messages, [
    '已使用自动压缩桥启动 Codex。仅星驰启用 compactAt，其他供应商选项保留。',
    '已恢复启用自动压缩前的插件选项。下次可从正常 Codex 图标启动。',
    '插件选项已是启用前的设置，无需再次恢复。',
    '已使用自动压缩桥启动 Codex。仅星驰启用 compactAt，其他供应商选项保留。',
    '已使用自动压缩桥启动 Codex。仅星驰启用 compactAt，其他供应商选项保留。',
  ]);
});

test('a failed app launch rolls options back and permits a later retry with the same backup', async t => {
  const h = await launcherFixture(t);
  h.setOpenStatus(1);
  await assert.rejects(launchBridge(h.manifest, { platform: 'darwin', run: h.run }), /previous plugin options were restored/);
  assert.deepEqual(h.list.plugins[0].options, h.original);
  assert.deepEqual(h.messages, []);
  const backup = await h.backup();
  h.setOpenStatus(0);
  await launchBridge(h.manifest, { platform: 'darwin', run: h.run });
  assert.equal(h.list.plugins[0].options.providers.xingchiapi.compactAt, 80);
  assert.equal(await h.backup(), backup);
  assert.deepEqual(h.messages, ['已使用自动压缩桥启动 Codex。仅星驰启用 compactAt，其他供应商选项保留。']);
});

test('a saved backup never permits enabling or restoring over newer user options', async t => {
  const h = await launcherFixture(t);
  await launchBridge(h.manifest, { platform: 'darwin', run: h.run });
  h.list.plugins[0].options = { ...h.list.plugins[0].options, language: 'de', custom: { preserve: true } };
  h.save();
  const updated = structuredClone(h.list.plugins[0].options), backup = await h.backup();
  h.calls.length = 0;
  await assert.rejects(launchBridge(h.manifest, { platform: 'darwin', run: h.run }), /已有不同的选项备份/);
  await assert.rejects(launchBridge(h.manifest, { platform: 'darwin', run: h.run, restore: true }), /已有变化/);
  assert.deepEqual(h.list.plugins[0].options, updated);
  assert.equal(await h.backup(), backup);
  assert.equal(h.calls.some(([command]) => command === '/test/magpie' || command === '/usr/bin/open'), false);
  assert.deepEqual(h.messages, ['已使用自动压缩桥启动 Codex。仅星驰启用 compactAt，其他供应商选项保留。']);
});

test('desktop launcher refuses to interrupt a running app before changing any options', async () => {
  const temp = await mkdtemp(path.join(tmpdir(), 'turn-guard-launch-'));
  try {
    const manifest = path.join(temp, 'install.json');
    await writeFile(manifest, JSON.stringify({ app: '/Applications/ChatGPT.app' }));
    const calls = [];
    await assert.rejects(launchBridge(manifest, { platform: 'darwin', run(command, args) { calls.push([command, args]); return { status: 0 }; } }), /先完全退出/);
    assert.deepEqual(calls, [['/usr/bin/pgrep', ['-a', '-x', 'ChatGPT']]]);
  } finally { await rm(temp, { recursive: true, force: true }); }
});

test('desktop launcher backs up and restores only Turn Guard options', async t => {
  const messages = captureLauncherMessages(t);
  const temp = await mkdtemp(path.join(tmpdir(), 'turn-guard-launch-'));
  try {
    const configDir = path.join(temp, 'magpie'), sourceDir = path.join(configDir, 'plugins/node_modules/magpie-turn-guard/src');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, 'index.js'), 'const marker="[magpie-turn-guard:compact:v1]";');
    const original = { language: 'zh-CN', providers: { xingchiapi: { warnAt: 80, stopAt: 90 } } };
    const list = { plugins: [{ spec: 'github:cduyzh/magpie-turn-guard#v0.2.0', options: original }, { spec: 'untouched', options: { preserve: true } }] };
    await writeFile(path.join(configDir, 'plugins.json'), JSON.stringify(list));
    const manifest = path.join(temp, 'install.json');
    await writeFile(manifest, JSON.stringify({ app: '/Applications/ChatGPT.app', configDir, magpie: '/test/magpie', wrapper: '/test/wrapper' }));
    const calls = [];
    const run = (command, args) => { calls.push([command, args]); return { status: command === '/usr/bin/pgrep' ? 1 : 0 }; };
    await launchBridge(manifest, { platform: 'darwin', run });
    const applied = JSON.parse(calls.find(([command]) => command === '/test/magpie')[1][3]);
    assert.equal(applied.providers.xingchiapi.compactAt, 80);
    assert.ok(calls.at(-1)[1].includes('CODEX_CLI_PATH=/test/wrapper'));
    assert.deepEqual(JSON.parse(await readFile(path.join(configDir, 'plugins.json'), 'utf8')), list);
    list.plugins[0].options = applied;
    await writeFile(path.join(configDir, 'plugins.json'), JSON.stringify(list));
    calls.length = 0;
    await launchBridge(manifest, { platform: 'darwin', run, restore: true });
    assert.deepEqual(JSON.parse(calls.at(-1)[1][3]), original);
    assert.ok(!calls.some(([command]) => command === '/usr/bin/open'));
    assert.deepEqual(messages, [
      '已使用自动压缩桥启动 Codex。仅星驰启用 compactAt，其他供应商选项保留。',
      '已恢复启用自动压缩前的插件选项。下次可从正常 Codex 图标启动。',
    ]);
  } finally { await rm(temp, { recursive: true, force: true }); }
});
