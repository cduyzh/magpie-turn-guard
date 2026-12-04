#!/usr/bin/env node

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const repository = 'cduyzh/magpie-turn-guard';
const workflow = 'publish.yml';
const root = fileURLToPath(new URL('../', import.meta.url));
const identifier = '(?:0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
const releaseTag = new RegExp(`^v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(?:-${identifier}(?:\\.${identifier})*)?$`);

const help = `用法：
  node scripts/publish-from-terminal.mjs <tag> --prepare
  node scripts/publish-from-terminal.mjs <tag> [--no-wait]

tag 必须是 GitHub 上已存在的 vMAJOR.MINOR.PATCH，并指向当前 main commit。
可带 SemVer 预发布标识。
稳定版本发布到 latest，预发布版本发布到 next；不支持 build metadata。
无参数或 --help 只显示帮助。--prepare 仅执行只读预检查，不调度发布。
正常调用会在 main 上调度 publish.yml，确认唯一对应的 run 后等待结果。
--no-wait 在确认本次 run 及其 URL 后退出；发布仍在 GitHub Actions 中运行。

前置：gh 已登录 GitHub、publish.yml 已在 main 启用、npm Trusted Publisher
已绑定 ${repository} 的 publish.yml（不配置 GitHub Environment）。
本机不需要 npm 登录、npm token 或 Chrome；脚本不创建 tag、不 push。
`;

export function parseArguments(args) {
  if (!args.length || (args.length === 1 && ['--help', '-h'].includes(args[0]))) return { help: true };
  const options = { prepare: false, noWait: false };
  let tag;
  for (const argument of args) {
    if (argument === '--prepare' && !options.prepare) options.prepare = true;
    else if (argument === '--no-wait' && !options.noWait) options.noWait = true;
    else if (!argument.startsWith('-') && !tag) tag = argument;
    else throw new Error(`未知或重复参数：${argument}。使用 --help 查看用法。`);
  }
  assert(tag && releaseTag.test(tag), '请显式提供合法的 vMAJOR.MINOR.PATCH tag；可带 SemVer 预发布标识，不支持 build metadata。');
  assert(!(options.prepare && options.noWait), '--prepare 与 --no-wait 不能同时使用。');
  return { ...options, tag };
}

function command(program, args, { live = false } = {}) {
  const result = spawnSync(program, args, { cwd: root, env: { ...process.env, GH_HOST: 'github.com' }, encoding: 'utf8', stdio: live ? 'inherit' : 'pipe', timeout: live ? undefined : 30000 });
  if (result.error) throw new Error(`无法执行 ${program}：${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`${program} ${args.slice(0, 2).join(' ')} 失败（${result.signal ?? result.status}）${result.stderr?.trim() ? `：${result.stderr.trim()}` : ''}`);
  }
  return result.stdout?.trim();
}

function github(path, args = []) {
  return JSON.parse(command('gh', ['api', '--hostname', 'github.com', path, ...args]));
}

export function validatePackage(pkg, tag) {
  assert.equal(pkg.name, 'magpie-turn-guard', '包名必须为 magpie-turn-guard。');
  assert.equal(pkg.repository?.url, `https://github.com/${repository}.git`, 'package.json 必须声明 canonical repository。');
  assert(releaseTag.test(`v${pkg.version}`), 'package.json 版本必须为受支持的 SemVer。');
  if (tag) assert.equal(`v${pkg.version}`, tag, 'tag 与对应 commit 中的 package.json 版本不一致。');
  assert.notEqual(pkg.private, true, '不能发布 private 包。');
}

export function matchingRuns(runs, { title, workflowId, earliest }) {
  return runs.filter(run => run.display_title === title
    && run.event === 'workflow_dispatch'
    && run.head_branch === 'main'
    && run.workflow_id === workflowId
    && Date.parse(run.created_at) >= earliest);
}

export async function assertUnpublished(version, request = fetch) {
  const response = await request(`https://registry.npmjs.org/magpie-turn-guard/${encodeURIComponent(version)}`, { signal: AbortSignal.timeout(30000) });
  assert.equal(response.status, 404, response.status === 200
    ? `magpie-turn-guard@${version} 已在 npm 发布，拒绝重复调度。`
    : `npm registry 查询失败（${response.status}），发布已停止。`);
}

async function preflight(tag) {
  const local = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  validatePackage(local);
  assert.equal(realpathSync(command('git', ['rev-parse', '--show-toplevel'])), realpathSync(root), '脚本必须位于目标 Git 仓库中。');
  const origin = command('git', ['remote', 'get-url', 'origin']);
  assert([
    `https://github.com/${repository}.git`, `https://github.com/${repository}`,
    `git@github.com:${repository}.git`, `ssh://git@github.com/${repository}.git`,
  ].includes(origin), 'origin 必须指向 cduyzh/magpie-turn-guard。');

  const remote = github(`repos/${repository}`);
  assert.equal(remote.full_name, repository, 'GitHub repository 身份不一致。');
  assert.equal(remote.default_branch, 'main', '此发布流程要求默认分支为 main。');
  let object = github(`repos/${repository}/git/ref/tags/${encodeURIComponent(tag)}`).object;
  const tagObject = object.sha;
  for (let depth = 0; object.type === 'tag'; depth++) {
    assert(depth < 8, '附注 tag 嵌套过深。');
    object = github(`repos/${repository}/git/tags/${object.sha}`).object;
  }
  assert.equal(object.type, 'commit', '发布 tag 必须最终指向 commit。');
  assert.match(object.sha, /^[0-9a-f]{40}$/, 'GitHub 未返回完整 commit SHA。');
  const commit = object.sha;
  const content = github(`repos/${repository}/contents/package.json?ref=${commit}`);
  assert.equal(content.encoding, 'base64', 'GitHub package.json 内容编码异常。');
  const pkg = JSON.parse(Buffer.from(content.content, 'base64').toString('utf8'));
  validatePackage(pkg, tag);
  await assertUnpublished(pkg.version);
  const main = github(`repos/${repository}/git/ref/heads/main`);
  assert.equal(commit, main.object?.sha, 'tag 必须指向当前 main commit，才能让 npm provenance 与发布源码一致。请为当前 main 准备对应版本与 tag。');
  const definition = github(`repos/${repository}/actions/workflows/${workflow}`);
  assert.equal(definition.path, `.github/workflows/${workflow}`, '发布 workflow 路径不一致。');
  assert.equal(definition.state, 'active', 'publish.yml 尚未启用；先把工作流放到 main。');
  assert(Number.isSafeInteger(definition.id), 'GitHub 未返回有效 workflow ID。');
  console.log(`预检查通过：magpie-turn-guard@${pkg.version}\n${tag} → ${commit}\n目标：${repository} / ${workflow} / main\n分发标签：${pkg.version.includes('-') ? 'next' : 'latest'}`);
  return { commit, tagObject, workflowId: definition.id };
}

async function main(args) {
  const options = parseArguments(args);
  if (options.help) {
    console.log(help);
    return;
  }
  const { commit, tagObject, workflowId } = await preflight(options.tag);
  if (options.prepare) {
    console.log('仅完成只读预检查；未调度 GitHub Actions，OIDC 发布尚未验证。');
    return;
  }
  const currentTag = github(`repos/${repository}/git/ref/tags/${encodeURIComponent(options.tag)}`);
  assert.equal(currentTag.object.sha, tagObject, 'tag 在预检查期间被修改，请重新检查。');
  const requestId = randomUUID();
  const title = `npm publish ${options.tag} [${requestId}]`;
  const earliest = Date.now() - 60000;
  const indexUrl = `https://github.com/${repository}/actions/workflows/${workflow}`;
  console.log(`正在调度 ${title}\n若本机等待中断，可在此查找同一请求：${indexUrl}`);
  command('gh', ['workflow', 'run', workflow, '--repo', repository, '--ref', 'main',
    '--field', `tag=${options.tag}`, '--field', `request_id=${requestId}`, '--field', `expected_commit=${commit}`]);

  let run;
  let lookupError;
  const deadline = Date.now() + 120000;
  while (Date.now() < deadline) {
    try {
      const page = github(`repos/${repository}/actions/workflows/${workflow}/runs`, ['--method', 'GET',
        '--field', 'event=workflow_dispatch', '--field', 'branch=main', '--field', 'per_page=100']);
      const matches = matchingRuns(page.workflow_runs ?? [], { title, workflowId, earliest });
      assert(matches.length <= 1, `发现多个同 request_id 的 run，停止自动选择。请检查 ${indexUrl}`);
      if (matches.length === 1) {
        run = matches[0];
        break;
      }
    } catch (error) {
      if (error.code === 'ERR_ASSERTION') throw error;
      lookupError = error;
    }
    await delay(2000);
  }
  assert(run, `调度已提交，但尚未找到唯一对应的 run。请检查 ${indexUrl} 中的请求 ${requestId}；不要直接重复调度。${lookupError ? ` 最近查询错误：${lookupError.message}` : ''}`);
  assert(Number.isSafeInteger(run.id), 'GitHub 返回了无效 run ID。');
  const runUrl = `https://github.com/${repository}/actions/runs/${run.id}`;
  console.log(`已确认本次 run：${runUrl}`);
  if (options.noWait) {
    console.log(`发布在 GitHub Actions 中继续。手动等待：gh run watch ${run.id} --repo ${repository} --exit-status`);
    return;
  }
  try {
    command('gh', ['run', 'watch', String(run.id), '--repo', repository, '--exit-status', '--interval', '5'], { live: true });
    const completed = github(`repos/${repository}/actions/runs/${run.id}`);
    assert.equal(completed.display_title, title, '等待结束后 run 身份不一致。');
    assert.equal(completed.status, 'completed', 'run 尚未结束。');
    assert.equal(completed.conclusion, 'success', `run 结果为 ${completed.conclusion}。`);
  } catch (error) {
    throw new Error(`${error.message}\n本次 run：${runUrl}\n请先查看日志与 npm 状态，再决定后续操作。`);
  }
  console.log(`发布工作流成功，已完成公共 npm metadata / provenance / tarball integrity 读回。\n${runUrl}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(`发布未完成：${error.message}`);
    process.exitCode = 1;
  });
}
