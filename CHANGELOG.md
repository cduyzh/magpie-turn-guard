# Changelog

## 0.1.0 — 2026-12-01

- Initial Magpie middleware-only plugin, installable from GitHub.
- Configurable provider IDs and warn/stop thresholds; default `xingchiapi` 80/90.
- Stateless history estimates, parallel tool call grouping and compaction reset.
- Responses, Chat, Anthropic and Gemini system warnings; direct-model HTTP 400 checkpoints.
- Explicit compaction bypass and documented routed-group / upstream-counter limitations.
- Node unit tests and isolated integration tests against Magpie's actual MoeJS runtime.
