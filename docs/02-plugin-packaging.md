# 02 Plugin packaging

## Layout

```
fno-studio/                         (plugin root)
├─ .claude-plugin/plugin.json
├─ .mcp.json
├─ bin/fno-studio.cmd               CLI on Claude's PATH (status, environment, project, login)
├─ launcher/                        Node: resolves config/project, downloads + verifies the server, starts it
├─ cloud/                           Node MCP server "fno-cloud" (03, 04)
├─ agents/  skills/  hooks/hooks.json  monitors/monitors.json
└─ (server binaries are NOT in git; see 06)
```

## plugin.json (draft)

```json
{
  "name": "fno-studio",
  "displayName": "F&O Studio",
  "version": "0.1.0",
  "description": "Dynamics 365 Finance & Operations X++ development for Claude: metadata, build, deploy, test, debug.",
  "author": { "name": "Mohamed Nazmi" },
  "repository": "https://github.com/nazmolla/xpp-vscode",
  "license": "Apache-2.0",
  "keywords": ["dynamics365", "finance-operations", "x++", "d365fo"],
  "engines": { "claude-code": ">=2.1.323" },
  "network": { "hosts": ["*.crm.dynamics.com", "*.operations.dynamics.com", "developertools.powerplatform.microsoft.com", "login.microsoftonline.com", "github.com"] },
  "userConfig": {
    "config":   { "type": "string", "title": "D365FO configuration", "description": "XPPConfig JSON name; empty = CurrentMetadataConfig from the registry" },
    "project":  { "type": "string", "title": "X++ project (.rnrproj)", "description": "Empty = first **/*.rnrproj in the working folder" },
    "rules":    { "type": "string", "title": "Team rules file", "description": "Optional, as xpp.teamRules in the extension" },
    "clientId": { "type": "string", "title": "Entra app (client) ID", "description": "Optional public client for sign-in (03)" },
    "allowData":{ "type": "boolean", "title": "Allow business data queries", "description": "Off by default (03, decision D3)" }
  }
}
```

Check the final keys with `claude plugin validate --strict` (userConfig options are strict objects).

## .mcp.json

```json
{
  "mcpServers": {
    "fno-studio": {
      "command": "node",
      "args": ["${CLAUDE_PLUGIN_ROOT}/launcher/server.js",
               "--config", "${user_config.config}", "--project", "${user_config.project}", "--rules", "${user_config.rules}"]
    },
    "fno-cloud": {
      "command": "node",
      "args": ["${CLAUDE_PLUGIN_ROOT}/cloud/index.js"],
      "env": { "FNO_CLIENT_ID": "${user_config.clientId}", "FNO_ALLOW_DATA": "${user_config.allowData}" }
    }
  }
}
```

## Launcher (`launcher/server.js`)

Reproduces what [mcpProvider.ts](../upstream/xpp-vscode/src/mcpProvider.ts) and [environment.ts](../upstream/xpp-vscode/src/environment.ts)
do, without `vscode`:

1. **Configuration**: registry `HKCU\Software\Microsoft\Dynamics\AX7\Development\Configurations` →
   `CurrentMetadataConfig` → `%LOCALAPPDATA%\Microsoft\Dynamics365\XPPConfig\<name>.json`, unless `--config` is set.
   Reuse the registry/JSON reading in `environment.ts` once it is in the shared core (01, decision 2).
2. **Project**: `--project`, else the first `**/*.rnrproj` under the working folder (Claude Code's cwd), skipping
   `node_modules`/`bin`/`obj`. `xpp_select_project` still switches at run time.
3. **Server binary**: `%LOCALAPPDATA%\fno-studio\server\<version>\XppVsCode.Server.exe`; download from the GitHub
   release on first use and verify its SHA-256 against the manifest shipped in the plugin (06).
4. Spawn with `--config <json> [--project <rnrproj>] [--rules <file>] --activity-log`, pipe stdio straight
   through (stdout is protocol only; stderr is logs), forward exit code. Never add `--allow-data` here
   (the MCP server must not get data access; see 03).
5. Clear error on stdout-free failure paths (no config, PLD missing, not Windows): write to stderr and exit non-zero,
   so `/mcp` shows the reason.

Optional later: drop Node and use an `.mcpb` bundle for the server (`mcpServers` accepts `.mcpb`), once the
bundle format supports the download-on-first-use model or the binaries are small enough.

## Reused unchanged from ../xpp-vscode/server

- All 38 tools, their definitions ([Tools.json](../upstream/xpp-vscode/server/Resources/Tools.json)), the write policy and
  agent scope ([BridgeActions.cs](../upstream/xpp-vscode/server/Ported/MetaModel/BridgeActions.cs) registrations).
- `initialize` instructions = `XppCopilotSystemPrompt.txt`. Verify Claude Code shows MCP server instructions to the
  model; if not, duplicate the prompt as the `fno-studio:xpp` skill (05).

## Tool names in Claude

Claude Code names MCP tools `mcp__plugin_fno-studio_fno-studio__xpp_find_object`, etc. The agent generator (05) must
emit those names in `tools:` lists. Confirm the exact prefix with `/mcp` during phase 1.

## Verification

- `claude plugin validate ./fno-studio --strict`
- Reuse [smoke-test.ps1](../upstream/xpp-vscode/scripts/smoke-test.ps1) against the launcher (same 16 read-only calls).
- Reuse [security-probes.js](../upstream/xpp-vscode/scripts/security-probes.js) through the launcher: every probe PASS.
- Manual: `claude --plugin-dir ./fno-studio`, `/mcp` lists both servers, ask for `CustTable` fields.
