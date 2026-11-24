# 01 Architecture

## Today (VS Code)

```
VS Code extension (TypeScript, ../xpp-vscode/src)
 ├─ registers the MCP server            src/mcpProvider.ts
 ├─ 3 VS Code language model tools      xpp_open_element (src/goTo.ts), xpp_run_tests (src/tests.ts),
 │                                      xpp_query_data (src/database/queryTool.ts)
 ├─ cloud operations, VS Code auth      src/ude.ts, src/udeDeploy.ts, src/tests.ts, src/database/credentials.ts
 ├─ debugger (DAP)                      src/debug.ts (ProxyDebugAdapter, XppDebugger)
 └─ UI                                  designers, webviews, explorers
        │ stdio JSON-RPC
        ▼
XppVsCode.Server.exe (.NET Framework 4.8 x64, ../xpp-vscode/server)
 └─ 38 MCP tools                        server/Ported/Tools/ToolRouter.cs + server/Resources/Tools.json
```

## Target (Claude Code plugin)

```
Claude Code (Windows)
 └─ plugin "fno-studio"
     ├─ .mcp.json
     │   ├─ fno-studio   → launcher → XppVsCode.Server.exe --config … --project …   (unchanged server)
     │   └─ fno-cloud    → Node MCP server: deploy, sync, tests, data, UDE setup, debugger tools
     ├─ agents/          24 personas generated from ../xpp-vscode/scripts/agent-definitions.js
     ├─ skills/          system prompt + guides + workflows (build → deploy → test → debug)
     ├─ hooks/           production/permission guard, post-write validation
     ├─ monitors         debugger stop events, long-running operation progress
     └─ bin/             fno-studio CLI (environment, project, auth status)
```

## Decisions

1. **Reuse the .NET server unchanged.** It is already a stdio MCP server; Claude Code launches stdio servers
   natively. No HTTP transport. Only the start arguments (`--config`, `--project`, `--rules`, `--activity-log`,
   built in [mcpProvider.ts](../upstream/xpp-vscode/src/mcpProvider.ts)) need a launcher outside VS Code. See 02.
2. **Extract the cloud code into a VS Code–free TypeScript package** (`@fno-studio/core`), the way
   [src/scaffolding](../upstream/xpp-vscode/src/scaffolding) already is. Both the extension and the plugin's `fno-cloud`
   server use it, so fixes land once. VS Code–specific parts (auth session, progress UI, output channels) become
   injected interfaces (`TokenProvider`, `Progress`, `Log`).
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
| 38 metadata/XRef/build/analysis tools | `server/` | `fno-studio` MCP server | 02 |
| Run SysTest on the environment | `src/tests.ts` `runTests` | `fno-cloud` tool `xpp_run_tests` | 03 |
| Business data (read) | `src/database/*`, server `--allow-data` | `fno-cloud` tool `xpp_query_data` | 03 |
| Deploy, DB sync | `src/udeDeploy.ts` | `fno-cloud` tools `xpp_deploy`, `xpp_db_sync` | 03 |
| UDE setup / connect | `src/ude.ts`, `src/setup.ts`, `src/xppConfig.ts` | `fno-cloud` tools + skill | 03 |
| Debugger | `src/debug.ts` | `fno-cloud` debug tools + monitor | 04 |
| Agents | `scripts/agent-definitions.js` | `agents/*.md` | 05 |
| System prompt, guides | `server/Resources/XppCopilotSystemPrompt.txt`, `xpp_get_guide` | MCP instructions + skills | 05 |
| Team rules | `src/teamRules.ts` (`--rules`) | `userConfig` path → launcher | 02 |
| Live environment (forms, OData) | Microsoft's Dynamics 365 ERP MCP server | Referenced, not bundled | 05 |
