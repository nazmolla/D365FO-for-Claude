# 07 Roadmap and risks

## Phases

| Phase | Scope | Plans | Estimate | Exit criteria |
|---|---|---|---|---|
| 0 | Debugger spike | 04 | 1 day | `spike-results.md`: handshake yes/no, breakpoint bound/hit; option A or B chosen |
| 1 | Plugin MVP: launcher + existing 47 tools, `xpp` skill (rules + guide topics), agents generator target | 02, 05 | 1 week | Smoke test (16 calls) and security probes PASS through the launcher; agents load; validate --strict clean |
| 2 | Shared core extraction + auth without VS Code | 03 | 1–1.5 weeks | Extension golden master / smoke suites unchanged; token from own client ID and from az CLI |
| 3 | `fno-cloud`: deploy, sync, tests, environment status, data (opt-in) | 03 | 1–1.5 weeks | Live run on the test UDE: deploy `testcust`, sync, SysTest, 5 rows read; long operations via status polling |
| 4 | Debugger tools (option A or B) + safety + monitor | 04 | 2–3 weeks | Live: breakpoint in testcust and in standard (PurchTable `init`), triggered by SysTest, inspect, step, stop; idle auto-detach works |
| 5 | Hooks, remaining skills (UDE setup, wizards), release pipeline, docs | 05, 06 | 1 week | Tagged release installs from the marketplace on a clean machine |

Total: about 6–8 weeks. Phases 1 and 2 can run in parallel; 4 depends on 0, 2 and 3.

## Decisions

| # | Decision | Options | Outcome |
|---|---|---|---|
| D1 | Where the shared core and plugin live | Monorepo in `xpp-vscode` / separate repo consuming a package | **Decided**: core in `xpp-vscode/core` (`@fno-studio/core`); plugin in this repo, core consumed through the `upstream/xpp-vscode` submodule |
| D2 | Default sign-in | User's own client ID / az CLI / publisher multi-tenant app | **Decided (2026-12-14)**: Azure CLI only (the user's `az login`); own or multi-tenant app registration deferred |
| D3 | Business data from Claude | Off / opt-in Reader with hook / never | **Decided**: opt-in Reader + per-call ask, non-production only |
| D4 | Debugger | A standalone (needs spike + licence answer) / B VS Code as debug host | Open: B unless the spike passes and Microsoft's licence permits A in writing |
| D5 | Marketplace location | Inside `xpp-vscode` / separate repo | **Decided**: separate repo [nazmolla/D365FO-for-Claude](https://github.com/nazmolla/D365FO-for-Claude) |
| D6 | Wizards | Skills that call `xpp_create_object` / new `xpp_scaffold` tool over the vscode-free builders | **Decided**: skills that call `xpp_create_object` |

## Risks

| Risk | Impact | Mitigation |
|---|---|---|
| vsdbg handshake/licence blocks a standalone debugger | No VS Code–free live debugging | Option B; traces + SysTest + Infolog as standalone fallback |
| AI leaves AXHost stopped | UDE frozen for everyone | Idle auto-continue/detach, SessionEnd hook, frozen-time in every result |
| MCP tool timeouts on long operations | Failed deploys/tests from the model's view | Start + status polling, monitors |
| Claude Code plugin features still moving (monitors experimental, `engines`, MCP checks need recent versions) | Breakage on update | `engines` range, CI `plugin validate`, avoid experimental features for required paths |
| Undocumented Dataverse `msprov_*` actions change | Deploy/tests/data break in both products | Shared core = one fix; keep the manual fallbacks documented |
| Users without the Azure CLI | Environment tools unusable | NOT SIGNED IN says how to install it and run `az login`; metadata tools need no sign-in |
| Unsigned server exe | SmartScreen/AV friction | SHA-256 check; SignPath when configured |
| Drift between extension and plugin | Bugs fixed twice | Shared core, single agent source, one golden master and smoke suites for both |
| Write tools driven with less UI oversight | Unwanted metadata changes | Server write policy unchanged, PreToolUse hooks, read-only agents limited by `tools:` |

## Not planned

- UI features (designers, previews, explorers, Test Explorer, data/trace panels).
- Local AOS debugging without VS Code (no licence-clean .NET Framework engine).
- Non-Windows hosts.
- Claude.ai on the web (a different component set; local servers don't run there). Claude Desktop (the unified experience) runs them.
