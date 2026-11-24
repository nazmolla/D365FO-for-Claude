# D365FO-for-Claude — Implementation plan

Repo: https://github.com/nazmolla/D365FO-for-Claude. Source product: [xpp-vscode](../upstream/xpp-vscode) (submodule).
Approved. Based on design docs 01–07; decisions in [07](07-roadmap-risks.md#decisions). The plugin and marketplace
live in this separate repo (D5); the shared core lives in `xpp-vscode/core`, consumed through the submodule (D1).

## Repo layout

```
D365FO-for-Claude/
├─ .claude-plugin/marketplace.json        marketplace → plugins/fno-studio
├─ plugins/fno-studio/                    plugin root (what users install)
│  ├─ .claude-plugin/plugin.json          userConfig: config, project, rules, clientId, allowData
│  ├─ .mcp.json                           fno-studio (launcher → .NET server), fno-cloud (Node)
│  ├─ launcher/                           config/project discovery, server download + SHA-256 verify, spawn
│  ├─ cloud/                              fno-cloud MCP server (bundled JS)
│  ├─ agents/ skills/ hooks/ monitors/ bin/
│  └─ server-manifest.json                server version + hashes (binaries never in git)
├─ src/                                   TypeScript sources for launcher, cloud, hooks, CLI
├─ upstream/xpp-vscode/                   git submodule pinned to a release tag (D1)
├─ scripts/                               build, gen-agents, validate, smoke/security wrappers
├─ docs/                                  design docs 01–07 (moved), spike-results.md
├─ test/                                  unit + recorded-HTTP tests
└─ .github/workflows/ci.yml, release.yml
```

## Phase 0 — Repo bootstrap (0.5 day)
- Move 01–07 + README into `docs/`, new top-level README, LICENSE (Apache-2.0), .gitignore, .editorconfig.
- Node 20+ / TypeScript / esbuild, tests with `node --test`, type check with `tsc --noEmit` (same tools as `xpp-vscode/core`).
- Add `upstream/xpp-vscode` submodule pinned to the core release tag (or 842e9bd until tagged).
- CI skeleton: lint, test, `claude plugin validate --strict`.
- Initial commit + push to `main`.

## Phase 1 — Debugger spike (1 day) — doc 04
- Node script starts DebuggerProxy with an `az` token, raw DAP client: initialize(clr) → attach(AXHost.exe) →
  setBreakpoints on a `testcust` method → configurationDone; trigger via SysTest.
- Record handshake behaviour, breakpoint binding. Output `docs/spike-results.md` → choose option A or B (D4).
- No bypass/reverse-engineering of the vsdbg handshake.

## Phase 2 — Plugin MVP (1 week) — docs 02, 05
- `plugin.json`, `.mcp.json`, marketplace.json.
- Launcher: registry/XPPConfig discovery, `.rnrproj` discovery, download server zip from xpp-vscode release,
  SHA-256 verify against manifest, cache in `%LOCALAPPDATA%\fno-studio\server\<ver>`, spawn with
  `--config/--project/--rules/--activity-log` (never `--allow-data`), stderr-only errors.
- Skill `fno-studio:xpp` from `XppCopilotSystemPrompt.txt` (if MCP instructions aren't surfaced).
- Agent generator: reads `upstream/.../agent-definitions.js`, emits 24 `agents/<id>.md` + `fno-agents` skill;
  read-only agents get read-only `tools:`; MCP tool-name prefix confirmed via `/mcp`. `--check` mode in CI.
- `bin/fno-studio` CLI: `status`, `config`, `project`.
- Exit: smoke-test (16 read calls) + security-probes PASS through launcher; agents load; validate --strict clean.

## Phase 3 — Shared core + auth (3–4 days; core extraction DONE in xpp-vscode)
- DONE (xpp-vscode main, e54d2f2..842e9bd, pushed): `core/` = `@fno-studio/core` 0.1.0 — `Dataverse`,
  `deployPackages`, `syncDatabase`, `runTests`, `requestSqlCredentials`, `DataClient`, `loadEnvironment`,
  `checkUdeConnection`, `runUdeSetup`, deployState; host interfaces `TokenProvider`, `Log`, `Progress`,
  `OperationOptions{signal}`. Builds, 30 unit tests pass. Release.yml now publishes server zip + SHA-256 (a8d2cd7).
- Not extracted: debugger mapping in `src/debug.ts` → done in Phase 5 only if option A is chosen.
- Remaining: tag xpp-vscode (e.g. v0.17.2) so submodule + server zip are pinned to a release.
- Here: consume core via submodule (`upstream/xpp-vscode/core`, built in our build; bundled into fno-cloud by
  esbuild). Node `TokenProvider` — MSAL Node public client (userConfig.clientId) with DPAPI cache
  (`msal-node-extensions`), fallback `az account get-access-token`. `fno-studio login`. No secrets in chat.
- Data: core queries through `XppVsCode.Server.exe --allow-data`; fno-cloud starts its own private instance for
  that only when allowData is on (the fno-studio MCP server instance never gets the flag).
- Exit: tokens via both paths; `checkUdeConnection` succeeds against the test UDE from Node.

## Phase 4 — fno-cloud MCP server (1–1.5 weeks) — doc 03
- Tools: `xpp_environment_status`, `xpp_deploy`, `xpp_db_sync`, `xpp_run_tests`, `xpp_operation_status`
  (start + poll ≤60 s, never block past MCP timeout), `xpp_query_data` (only listed when allowData; Reader JIT,
  SELECT-only, row cap, non-production only).
- Stale-deploy warning, bounded output, `operations.log` for monitors.
- Exit: live on test UDE — deploy `testcust`, module sync, one SysTest class, 5 rows of `CustGroup`;
  security probes extended (data hidden when off, non-SELECT refused, prod refused).

## Phase 5 — Debugger tools (2–3 weeks) — doc 04
- Option per Phase 1. A: DAP client in fno-cloud + mapping logic moved to core. B: loopback MCP endpoint in the
  VS Code extension (127.0.0.1, random port, per-launch secret file with user-only ACL), fno-cloud forwards.
- Tools: debug_start / wait / stack / variables / evaluate (side-effect-free) / step / continue / breakpoints /
  infolog / stop.
- Safety: idle auto-continue+detach (120 s default), "frozen since" in every stopped result, OnlineDev only,
  orphaned proxy cleanup.
- Exit: live breakpoint in testcust + PurchTable `init`, triggered by SysTest, inspect, step, stop; kill test.

## Phase 6 — Hooks, skills, monitors (1 week) — doc 05
- PreToolUse: ask + prod check for deploy/sync/debug_start/query_data/delete_object; deny Write/Edit on
  PackagesLocalDirectory / metadata XML. PostToolUse validate after create/update. SessionStart health line,
  SessionEnd debug cleanup.
- Skills: build-deploy-test, debug, ude-setup, wizards (skills that call `xpp_create_object`, D6).
- Monitors: fno-operations, fno-debug (optional path only; tools work without them).

## Phase 7 — Release & docs (0.5–1 week) — doc 06
- xpp-vscode release.yml: also publish `fno-studio-server-X.Y.Z.zip` + SHA-256 (no Microsoft DLL check).
- This repo release.yml: bump submodule, build, gen agents, write server-manifest, validate, tag `vX.Y.Z`.
- Plugin README (requirements, install, userConfig, sign-in, data opt-in, debugger, ERP MCP companion).
- Exit: clean-machine install via `/plugin marketplace add nazmolla/D365FO-for-Claude`.

Total ≈ 5–7 weeks remaining. Phases 2 and 3 can run in parallel; 5 depends on 1, 3, 4.

## Hard rules carried over
Never redistribute Microsoft D365FO assemblies / DebuggerProxy / vsdbg; metadata changes only through the metadata
API; bounded tool output; changes need permission and never in production.
