# 验证记录

## v0.2.2 终端发布准备 — 2026-12-04

- Node.js **24.18.0** / npm **11.16.0**：`npm run check` **115/115 PASS**，包含新增的终端发布参数、包身份、已发布版本拒绝、npm 官方源异常停止及并发 Actions run 唯一关联校验。`publish:npm -- --help` 通过，未调度发布。
- `actionlint 1.7.12` 通过，6 个工作流内嵌 Node 代码块语法检查通过；真实执行 `publish:npm -- v0.2.1 --prepare` 时，脚本因 npm 官方源确认版本已存在而返回非零退出码，未调度 Actions。`git diff --check` 通过。
- `npm pack --dry-run --ignore-scripts --json` 确认 11 个文件，版本及固定图标 tag 为 `0.2.2`；工作流、测试及维护者终端脚本不包含在插件包中。打包检查不证明 OIDC 绑定或真实发布。
- `publish.yml` 将 resolve、prepare 与 publish 分为独立 job，仅 publish 获得 `id-token: write`。测试和打包时没有 OIDC 发布权限；发布 job 不检出版本源码，只下载本次 run 的包并校验 SHA-512/SHA-1，使用 `--ignore-scripts` 发布相同的 tarball。tag commit 与调度时的 `GITHUB_SHA` 必须完全相等，避免 npm provenance 声明错误的源码提交。
- npm CLI 的 `trust github` 支持绑定仓库与 workflow；npm 官方源对当前账户的 trust 查询要求二步验证。一次性配置、OIDC 实际发布及公开 provenance 读回须用后续真实结果分别证明，不能从 dry-run 推导。

## v0.2.1 安装更新与当前 Codex 回归 — 2026-12-04

- 已安装 Magpie **0.1.5305** / Bun **1.4.5**：使用独立 `XDG_CONFIG_HOME`、`XDG_CACHE_HOME` 和 Bun 缓存，仅安装本插件，依次执行默认分支来源的 `plugin add`、保存星驰 80/90 选项、`plugin update`、`plugin list --json`，全部 exit 0，更新输出 `plugins updated`。读回版本 `0.2.1`、代码提交 `7552574`，选项精确保留。正式 `plugins.json`、插件依赖清单、`bun.lock` 与 `.bun-tag` 前后 SHA-256 相同，未更新其他插件。GUI 更新按钮未点验。
- 确认固定附注 tag 的误报原因：`v0.2.1` tag 对象为 `b9fa5fb`，指向代码提交 `7552574`。默认分支来源的 Bun 安装记录与 Magpie 获取的远程代码提交一致。本次未重写 tag 或修改 Magpie 核心。
- 第一轮更新测试仅隔离 XDG，未隔离进程 HOME，曾导致正式 Codex 模型目录被 Magpie 同步为空；已用官方 `magpie agent config codex --json` 生成的合法目录恢复，原模型选择、供应商与 token 阈值保留。后续测试同时隔离进程 HOME、USERPROFILE、CODEX_HOME 及 XDG，并检查正式 Codex 配置与模型目录的前后指纹。只比较 Magpie 配置不足以证明完整隔离。
- 当前 **Codex CLI 0.173.0-alpha.4.1** / Node **24.18.0**，真实 Magpie/MoeJS 源码 `0f88e6d4bf4bea8808b0af7ceda1aee6996c45d0`：四个隔离全链路场景重新全部通过，无需兼容性改动。连续两次原生压缩并续跑产生 7 次普通请求、2 次摘要请求、2 次完成的 `contextCompaction` 与 6 条最终答复；实际发往上游的历史项数为 `[3,5,7,11,4,6,8,14,4]`。其他供应商 7 次普通请求、0 次摘要请求；摘要失败和用户中断均在 3 次普通请求、1 次摘要请求后停止，不自动续跑。所有 middleware hook failures 为 0，内部 RPC 响应未泄漏给客户端，源码哈希全程稳定。
- 星驰实网短回复场景：独立 HOME / USERPROFILE / CODEX_HOME / XDG，真实上游 `api.xingchiapi.com`、模型 `gpt-6.1-sol`，`compactAt:1`。真实 Magpie/MoeJS 源码为 `93ce0f423da24aca5db98bd3ff4bc8e3598a9dd5`，Codex CLI 为 `0.173.0-alpha.4.1`。2 次普通请求、1 次摘要请求全部 HTTP 200，1 次原生 `contextCompaction` 完成后自动答复 `LIVE_ACK_2`。测试客户端只发送 2 次用户 `turn/start`，压缩 RPC 为 0；压缩由本包桥触发。原生 `replacement_history` 中 assistant 回复组从 1 变为 0，待答用户消息恰好保留 1 条；8 个正式 Magpie/Codex 文件的 SHA-256 前后相同。短 ACK 场景的文本总量从 6082 增至 6790 个字符，故该场景只能证明原生压缩、轮次重置与自动续跑，不能证明 token 或文本总量下降。
- 同一实网及引擎版本的长回复场景：首答为 120 行合成文本，仍只算 1 个回复组。2 次普通请求、1 次摘要请求全部 HTTP 200；客户端仍只发送 2 次用户 `turn/start`、0 次压缩 RPC。桥触发的 1 次原生 `contextCompaction` 完成后自动续跑并得到 `LIVE_ACK_2`，内部 RPC 响应未泄漏给客户端，middleware hook failures 为 0。对比阈值拦截时的待答历史与压缩后实际续跑历史，文本 **9995→7025 个字符（减少 2970）**，assistant 回复组 **1→0**，待答用户消息仍恰好 1 条；原生历史项总数为 **9→9**。`report.json` 的 HTTP 观察与 `native-history-evidence.json` 的原生 rollout 统计相互印证；本例字符数与 UTF-8 字节数相同，没有据此断言 token 数下降。
- 实网隔离审计：长回复场景的 `environment.json` 记录 `formalFilesUnchanged:false`，唯一变化路径为正式 Magpie 的 `settings.json`。现成并发审计只发现 `/windowAt` 变化、备份与基线哈希相同，未推断写入来源；因此不能宣称本轮所有正式文件均未变化。两轮都使用独立测试配置；清理审计确认测试进程已退出、临时凭据副本已删除、剩余测试文件未检出本次星驰凭据，未继续发起实网请求。
- 当前桌面进程没有加载桥的启动环境，正式选项仍为星驰 `warnAt:80 / stopAt:90`，无 `compactAt`；桌面激活仍待完成。低阈值实网测试没有校准星驰的 100 轮私有计数。npm 发布、社区 PR 合并也需分别核验，不能从本节测试推导。

## v0.2.1 — 2026-12-02

- Node.js 24.18.0：`npm run check` **110/110 PASS**，包括默认空供应商跨协议放行、四协议双语言上游提示无 `magpie` 且幂等、本地拒绝标记保留，以及原有自动压缩桥和安装器回归。
- 真实 Magpie/MoeJS：**19 个顶层测试、13 个子测试通过**；另 1 个仅适用于未来原生宿主能力的测试按原逻辑跳过，0 load errors、0 hook failures。
- 真实 Codex 0.171.0-alpha.13.2 全链路四场景重新通过：连续两次原生压缩并续跑、未配置供应商隔离、摘要失败停止、摘要进行中用户中断后停止。成功场景历史项数仍为 `[3,5,7,11,4,6,8,14,4]`；测试期间源码哈希稳定，供应商为本机脚本化 HTTP 服务。
- 默认空规则同时在源码、package manifest 和 options schema 中声明。既有显式供应商规则仍有效；Codex 启动器的显式启用、备份、恢复及桥协议保持不变。
- 独立只读审查未发现阻塞问题；`git diff --check` 通过。桌面重启后的实际启用、星驰实网轮数校准及 npm 发布/社区收录仍需分别核验，不能由这些测试推导。

## v0.2.0 — 2026-12-02

验证环境：macOS arm64，Node.js 24.18.0，Codex CLI **0.171.0-alpha.13.2**；Magpie 源码 **93ce0f423da24aca5db98bd3ff4bc8e3598a9dd5**，对应已安装 CLI/gateway **0.1.5235**。结果限定于这些实际测试版本，不承诺其他桌面构建完全兼容。

### 单元与引擎验证

- `npm run check`：**101 tests passed，0 failed**，包含默认行为、按供应商 `compactAt`、结构化决定、真实本机 HTTP 代理、RPC 生命周期、原生 turn 关联、取消后的迟到/重复请求、子 agent 输入限制、超时、历史未缩短拦截，以及启动器安装/备份/恢复回归；源文件语法检查通过。
- 真实 Magpie/MoeJS middleware harness：**17 个顶层测试和原有 9 个子测试通过**；另 1 个仅适用于未来原生宿主能力的测试明确跳过。现有宿主的结构化桥决定已实际执行，0 load errors，0 hook failures。
- 安装器用隔离临时目录及模拟启动函数验证。另在本机只读核对 App 的实际可执行文件、`pgrep -a` 包含祖先进程的行为、`open --env` 和桌面包中的 CLI override 入口；没有为验收强制退出当前桌面。

### 真实 Codex 全链路

`test/codex-harness` 使用**真实 Codex app-server、真实 Magpie gateway handler/MoeJS、本包实际 stdio bridge**，供应商为隔离的本机脚本化 HTTP 服务。测试期间 HOME、CODEX_HOME 和 XDG 配置均隔离，token 阈值设置得高于测试历史，不靠 token 自动压缩触发。压缩阈值为 3 组，暂停阈值为 8 组，便于快速重复验证。

| 场景 | 实际结果 |
| --- | --- |
| 连续两个压缩窗口 | 2 次原生 `contextCompaction` 完成；7 次普通上游请求、2 次摘要请求，6 条最终答复 |
| 未配置的另一供应商 | 7 次普通请求、0 次摘要请求，未自动压缩 |
| 摘要 HTTP 400 失败 | 3 次普通请求、1 次摘要请求；保留原生失败，未自动继续或重复压缩 |
| 摘要 HTTP 请求期间用户中断 | 上游实际收到摘要后中断，3 次普通请求、1 次摘要请求；原生 interrupted，未自动继续 |

成功场景上游历史项数依次为 **`[3,5,7,11,4,6,8,14,4]`**。两次摘要后分别 **11→4、14→4**，历史中的模型回复组均 **3→0**。硬断言还检查了：真实 `exec_command` 执行 `printf` 并带回 `E2E_TOOL_DONE`、工具调用和结果始终配对、每次压缩后的待答用户请求只保留一次、内部 RPC 响应不泄漏给客户端。所有场景的 MoeJS hook failures 均为 0。

另有隔离单元/真实 HTTP 边界测试覆盖结构化 marker 的严格格式、供应商/线程/原生 turn 关联、迟到请求、用户新输入、未知或未缩短历史，以及同一压缩决定不能造成自动循环。`thread/read` 展示历史未被用来证明模型上下文缩短；证据来自实际续跑 HTTP 请求。

### 可复现命令

```sh
npm run check
MAGPIE_SOURCE=/path/to/magpie npm run test:magpie
MAGPIE_SOURCE=/path/to/magpie \
MAGPIE_TURN_GUARD_CODEX=/absolute/path/to/codex \
npm run test:codex
npm pack --dry-run
git diff --check
```

为真实引擎测试增加 `MAGPIE_TURN_GUARD_EVIDENCE=/tmp/turn-guard-evidence`，可保留环境信息、四个场景的 JSON 报告和客户端协议 trace。其中仅包含本测试合成请求，不记录 HTTP 鉴权头；默认不保留临时配置或 trace。

### 尚未证明的范围

- **不是星驰实网测试**：未发送真实 100 轮对话，无法校准星驰私有轮数口径，也不能保证估算阈值一定早于上游限制。
- **不是桌面 UI 验收**：真实 app-server 引擎测试不代表当前运行中的桌面已启用桥。需要完全退出后通过安装的启动器重新打开；桥不能热插。
- `compactAt` 默认仍为 0。只有明确启用桥和对应供应商阈值才自动压缩；默认星驰 80/90 预警/暂停保持不变。原有 Codex 全局 token 阈值无需更改。
- GitHub/npm 发布、社区 PR 审核及本机实际安装状态需要分别核实，不能从本地测试通过推导。

## v0.1.1 historical verification — 2026-12-01

## Verified locally

- Node.js 24.18.0 / Bun-compatible runner: **43 tests passed**, 0 failed; source and test-runner syntax checks passed.
- Real Magpie middleware integration: **14 top-level tests with 9 subtests passed**, 0 load errors and 0 hook failures. This executes `middleware.Begin`, `Run.Request`, `Run.Tried` and the actual MoeJS runtime.
- Magpie source revision: `93ce0f423da24aca5db98bd3ff4bc8e3598a9dd5`; installed Magpie CLI/gateway: `0.1.5235`; macOS arm64.
- `magpie plugin add github:cduyzh/magpie-turn-guard#v0.1.1` discovers `onRequest` and `onProvider`; arbitrary provider options save and read back with no plugin load errors.
- A live Responses request at `stopAt: 1` returned HTTP 400 containing `[magpie-turn-guard]` and `/compact`, without forwarding to Xingchi. Default Xingchi thresholds were restored to 80/90.
- The current Codex session recorded one `compacted` event and continued normally; normal 80/90 protection was restored afterward.
- `npm pack --dry-run`: runtime entry, schema, README, changelog and MIT license included; no dependencies, credentials or machine-specific paths in the package.

## Scenarios covered

- 79/80/89/90 boundaries, arbitrary provider IDs and thresholds, warning-only/stop-only/off modes.
- Real Responses `tool_search_call`/`tool_search_output` histories, including 100 reply groups reaching the default stop.
- Magpie's complete compaction system/user prompt set, 2048-byte lead window and Minis/Alma variants.
- `compaction`, `compaction_summary`, `context_compaction` and Magpie-decoded Codex summary boundaries.
- Routing groups warn only for the selected provider; `warnAt: 0` stays silent.
- Anthropic trailing assistant prefill is not counted as a completed reply.
- Responses, Chat, Anthropic and Gemini retain their native history and system fields.
- Invalid provider configuration produces a visible diagnostic; no hidden state is shared across conversations.

## Limits

- No real Xingchi 100-turn conversation was sent. Its exact counter may differ from estimated response groups.
- A model may ignore the soft warning; a routing group cannot be rejected at `onProvider` in Magpie's API.
- The plugin never executes `/compact` itself.

## Reproduce

```sh
node --test test/*.test.js
node --check src/index.js
MAGPIE_SOURCE=/path/to/magpie node scripts/test-magpie.mjs
```
