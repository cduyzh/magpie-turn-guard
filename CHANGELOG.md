# Changelog

## 0.1.1 — 2026-12-01

- Count real Responses `tool_search_call`/`tool_search_output` turns and separate consecutive tool runs.
- Match Magpie's full compaction prompt set, 2048-byte lead window and Minis/Alma rules.
- Reset history at `context_compaction` boundaries.
- Keep `warnAt: 0` silent for routed groups and diagnose non-object provider configuration.
- Exclude Anthropic trailing assistant prefill from completed response groups.
- Add real Magpie/MoeJS regressions for these payloads.

## 0.1.0 — 2026-12-01

- Initial Magpie middleware-only plugin, installable from GitHub.
- Configurable provider IDs and warn/stop thresholds; default `xingchiapi` 80/90.
- Stateless history estimates, parallel tool call grouping and compaction reset.
- Responses, Chat, Anthropic and Gemini system warnings; direct-model HTTP 400 checkpoints.
- Explicit compaction bypass and documented routed-group / upstream-counter limitations.
- Node unit tests and isolated integration tests against Magpie's actual MoeJS runtime.
