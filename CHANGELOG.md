# Changelog

## 0.2.2 — 2026-12-04

- Add a terminal entry point that dispatches and waits for the repository's npm publishing workflow, correlating each request with its exact GitHub Actions run.
- Publish through GitHub Actions OIDC trusted publishing without a stored npm publish token. Validate the release tag, commit, package version and public registry state before publishing the tested tarball.
- Document one-time npm trust setup, routine terminal publishing and verification limits; update the versioned icon URL. Provider rules and automatic-compaction behavior are unchanged.

## 0.2.1 — 2026-12-02

- Default to `providers: {}` so the public middleware only processes explicitly configured providers. Existing saved provider rules remain effective; the opt-in Codex launcher still prepares Xingchi thresholds when explicitly used.
- Use a neutral deduplication marker in upstream warnings across all supported protocols and languages. Keep local rejection and bridge decision markers unchanged.
- Align the icon URL with this package's release tag and document provider-neutral setup examples for community review.

## 0.2.0 — 2026-12-02

- Add opt-in, per-provider `compactAt` (default `0`) and `compactionBridge: "codex-stdio-v1"` for Codex automatic compaction.
- Add a dependency-free app-server stdio bridge. It consumes only the plugin's structured HTTP 400 decision, calls the official `thread/compact/start`, then resumes with `turn/start` and an empty input.
- Use existing Magpie middleware APIs; no custom Magpie binary, token-usage manipulation, or conversation rewriting is needed.
- Prepare macOS CLI/app launchers with explicit activation, saved options, and restoration; never interrupt an already running desktop.
- Keep existing defaults, older hosts and unsupported clients on the existing warning/pause behavior; a hard stop always takes priority.
- Leave compaction requests untouched and reset estimates at existing summary boundaries.
- Add Node, real-Magpie-engine and opt-in real-Codex-engine integration coverage. See TESTING.md for the verification scope, results and desktop/live-provider limitations.

## 0.1.2 — 2026-12-01

- Add an editable shield-and-turn icon and its 256×256 PNG export.
- Declare the versioned HTTPS icon through `magpie.icon` for Discover and Installed.
- Include icon assets in the npm package and document discovery versus community review.
- Keep middleware behavior and default Xingchi thresholds unchanged.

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
