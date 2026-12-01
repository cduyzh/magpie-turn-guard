# v0.1.1 verification — 2026-12-01

## Verified locally

- Node.js 24.18.0 / Bun-compatible runner: **43 tests passed**, 0 failed; source and test-runner syntax checks passed.
- Real Magpie middleware integration: **14 top-level tests with 9 subtests passed**, 0 load errors and 0 hook failures. This executes `middleware.Begin`, `Run.Request`, `Run.Tried` and the actual MoeJS runtime.
- Magpie source revision: `93ce0f423da24aca5db98bd3ff4bc8e3598a9dd5`; installed Magpie CLI/gateway: `0.1.5235`; macOS arm64.
- `magpie plugin add github:cduyzh/magpie-turn-guard#v0.1.1` discovers `onRequest` and `onProvider`; arbitrary provider options save and read back with no plugin load errors.
- A live Responses request at `stopAt: 1` returned HTTP 400 containing `[magpie-turn-guard]` and `/compact`, without forwarding to Xingchi. Default Xingchi thresholds were restored to 80/90.
- The current Codex session compacted successfully: one `compacted` event, effective history dropped to 6 estimated turns at compaction, then normal protection was restored.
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
