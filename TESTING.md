# v0.1.0 verification — 2026-12-01

## Verified locally

- Node.js 24.18.0: **37 tests passed**, 0 failed; source and test-runner syntax checks passed.
- Real Magpie middleware integration: **11 top-level tests with 5 subtests passed**, 0 load errors and 0 hook failures. This executes `middleware.Begin`, `Run.Request`, `Run.Tried` and the actual MoeJS runtime, not a Node substitute.
- Magpie source revision: `93ce0f423da24aca5db98bd3ff4bc8e3598a9dd5`; MoeJS `v0.1.0-alpha.11`; Go 1.27.1 on macOS arm64.
- Installed Magpie 0.1.5181 CLI: package installation, `onRequest` / `onProvider` discovery, arbitrary provider options save and JSON read-back succeeded in isolated HOME/XDG directories; no plugin load errors.
- Running Magpie 0.1.5181 gateway: a minimal Responses request with one estimated assistant response group and a temporary `stopAt: 1` returned HTTP 400 containing `[magpie-turn-guard]` and `/compact`; the provider was not called. The normal protective thresholds were restored immediately afterward.
- `npm pack --dry-run`: runtime entry, schema, README, changelog and MIT license included; no dependencies, credentials or machine-specific paths in the package.

## Scenarios covered

- 79/80/89/90 boundaries, custom provider IDs and thresholds, warning-only/stop-only/off modes.
- Other providers preserved byte-for-byte by Magpie's middleware chain.
- Routed groups use the actual provider for warnings and do not pretend to support hard stops.
- Parallel tool calls and reasoning grouped without double-counting; tool-only responses counted; tool outputs excluded.
- Native compaction trigger, compact endpoint, metadata and supported system/user compaction prompts bypassed.
- Chat `system`/`developer` and Gemini `systemInstruction` compaction prompts allowed past stopAt.
- Both native compaction items and Magpie-decoded Codex summary messages reset estimates; protection activates again after enough new history.
- Interleaved chats, retries and new conversations carry no shared counter.
- Four protocols retain original messages and use their native instruction fields.

## Not established by these tests

- No real Xingchi 100-turn conversation was sent. The provider's exact counter and whether it matches response groups remain unknown.
- These are runtime integration tests plus CLI installation tests, not a complete HTTP gateway test or Codex UI test.
- A model may ignore the soft warning. A routing group cannot be rejected at `onProvider` in Magpie's current API.
- Tests of compaction bypass/reset do not mean this plugin itself executes `/compact`.

## Reproduce

```sh
node --test test/*.test.js
node --check src/index.js
MAGPIE_SOURCE=/path/to/magpie node scripts/test-magpie.mjs
```

The integration runner uses temporary config/module directories and removes only those directories after testing. The repository's GitHub workflow runs both Node tests and the real runtime against the pinned Magpie source revision above.
