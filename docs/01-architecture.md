# 01 Architecture

## Today (VS Code)

```
VS Code extension (TypeScript, ../xpp-vscode/src)
 ├─ registers the MCP server            src/mcpProvider.ts
 ├─ 7 VS Code language model tools      open element, deploy, run tests, environment status,
 │                                      request DB credentials, query data, reconcile data
 ├─ cloud operations, VS Code auth      src/ude.ts (sign-in); the operations are in core/ (@fno-studio/core)
 ├─ debugger (DAP)                      src/debug.ts (ProxyDebugAdapter, XppDebugger)
 └─ UI                                  designers, webviews, explorers
        │ stdio JSON-RPC
        ▼
XppVsCode.Server.exe (.NET Framework 4.8 x64, ../xpp-vscode/server)
 └─ 47 MCP tools                        server/Ported/Tools/ToolRouter.cs + server/Resources/Tools.json
```

## Target (Claude Code plugin)

```
Claude Code (Windows)
 └─ plugin "fno-studio"
     ├─ .mcp.json
     │   ├─ fno-studio   → launcher → XppVsCode.Server.exe --config … --project … --tool-list full   (unchanged server)
     │   └─ fno-cloud    → Node MCP server: deploy, sync, tests, data, UDE setup, debugger tools (Phase 4/5)
     ├─ agents/          25 personas generated from ../xpp-vscode/scripts/agent-definitions.js
     ├─ skills/          xpp (rules + guide topics → xpp_get_guide), fno-agents (routing), workflows later
     ├─ hooks/           production/permission guard, post-write validation
     ├─ monitors         debugger stop events, long-running operation progress
     └─ (no bin/: Claude Desktop refuses it; status is the fno_status tool and `node launcher/launcher.js status`)
```

## Decisions

1. **Reuse the .NET server unchanged.** It is already a stdio MCP server; Claude Code launches stdio servers
   natively. No HTTP transport. Only the start arguments (`--config`, `--project`, `--rules`, `--activity-log`,
   built in [mcpProvider.ts](../upstream/xpp-vscode/src/mcpProvider.ts)) need a launcher outside VS Code. See 02.
2. **Extract the cloud code into a VS Code–free TypeScript package** (`@fno-studio/core`), the way
   [src/scaffolding](../upstream/xpp-vscode/src/scaffolding) already is. Both the extension and the plugin's `fno-cloud`
   server use it, so fixes land once. VS Code–specific parts (auth session, progress UI, output channels) become
   injected interfaces (`TokenProvider`, `Progress`, `Log`). **Done** in xpp-vscode (`core/`): deploy, sync, tests,
   data, credentials, environment discovery/status/configurations, deployState, insights, reconcile, UDE setup.
   - Alternative considered: move the cloud code into the .NET server. Rejected for now: it would duplicate tested
     TypeScript and the extension would need it too; revisit if a single binary becomes important.
3. **Keep the extension the primary product.** The plugin is a second host of the same core; nothing in the
   extension is removed. Shared code lives in `xpp-vscode` (monorepo) or a package both consume; see 07, open
   decision D1.
4. **Windows only**, like the extension: the server needs PackagesLocalDirectory and the D365FO assemblies from
   the user's installation.

## Capability map

| Capability | Source in ../xpp-vscode | Plugin component | Plan |
|---|---|---|---|
| 47 metadata/XRef/build/analysis tools | `server/` | `fno-studio` MCP server | 02 |
| Environment status | `core/src/environment/status.ts`, deployState | `fno-cloud` tool `xpp_environment_status` | 03 |
| Run SysTest on the environment | `core/src/tests.ts` | `fno-cloud` tool `xpp_run_tests` | 03 |
| Business data (read), DB credentials, reconcile | `core/src/data/*`, `core/src/analytics/reconcile.ts`, server `--allow-data` | `fno-cloud` tools `xpp_query_data`, `xpp_request_db_credentials`, `xpp_reconcile_data` | 03 |
| Deploy, DB sync | `core/src/deploy.ts` | `fno-cloud` tool `xpp_deploy` (+ sync options) | 03 |
| UDE setup / connect | `core/src/environment/setup.ts`, `ude.ts` | `fno-cloud` tools + skill | 03 |
| Debugger | `src/debug.ts` | `fno-cloud` debug tools + monitor | 04 |
| Agents | `scripts/agent-definitions.js` | `agents/*.md` (generated) | 05 |
| Core prompt, guide | `server/Resources/XppCopilotSystemPrompt.txt` (MCP instructions), `xpp_get_guide(topic)` | MCP instructions + `xpp` skill (topic index only) | 05 |
| Team rules | `src/teamRules.ts` (`--rules`) | `userConfig` path → launcher | 02 |
| Live environment (forms, OData) | Microsoft's Dynamics 365 ERP MCP server | Referenced, not bundled | 05 |
