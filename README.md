# D365FO for Claude

F&O Studio for **Claude Code**: Dynamics 365 Finance & Operations X++ development as a Claude Code plugin.
Metadata, cross-references, build, deploy, database sync, SysTest, debugging and the F&O Studio agents, without VS Code.

> Status: in development (Phase 2 MVP: the F&O Studio MCP server, 25 agents, skills). Not released yet. See the
> [implementation plan](docs/implementation-plan.md).

It is a second host of [F&O Studio](https://github.com/nazmolla/xpp-vscode) (the VS Code extension), reusing:

- the F&O Studio MCP server (`XppVsCode.Server.exe`, 47 tools), downloaded from the extension's releases and verified
  by SHA-256; never committed here;
- `@fno-studio/core` (deploy, DB sync, SysTest, data access, UDE setup) from `xpp-vscode/core`;
- the agent definitions, generated into Claude subagents (`fno-studio:<id>`).

## Repository

```
docs/                     design docs 01–07 and the implementation plan
upstream/xpp-vscode/      git submodule: F&O Studio (core, server tools, agent definitions)
.claude-plugin/           marketplace "fno-studio"
plugins/fno-studio/       the plugin: manifest, .mcp.json, launcher and fno-cloud bundles, agents, skills, bin/fno-studio
src/launcher/             launcher sources (bundled into plugins/fno-studio/launcher/launcher.js)
src/cloud/                fno-cloud sources (bundled into plugins/fno-studio/cloud/cloud.js)
scripts/                  build, gen-agents, e2e, security-probes, check-docs
test/                     unit tests
```

## Install

Once released (Claude Code 2.1.275 or later):

```n/plugin install fno-studio --marketplace nazmolla/D365FO-for-Claude
```n
## Try it locally

```
claude --plugin-dir ./plugins/fno-studio
```

The plugin's MCP server `fno-studio` starts `node launcher/launcher.js serve`, which finds the D365FO configuration
(plugin option `config`, `XPP_CONFIG`, or Visual Studio's active one in the registry), the project (option `project`,
`XPP_PROJECT`, or the first `*.rnrproj` in the folder) and the team rules (`.xpp/agent-rules.md`), downloads the pinned
F&O Studio server release on first use (SHA-256 checked) into `%LOCALAPPDATA%\fno-studio\server`, and starts it.
`fno-studio status` shows what it resolved.

## Environment tools (fno-cloud)

The second MCP server, `fno-cloud` (`node cloud/cloud.js`), works on the environment, not the metadata:
`xpp_sign_in`, `xpp_sign_out`, `xpp_environments`, `xpp_select_environment`, `xpp_environment_status`,
`xpp_connect_environment` (sets this machine up for a unified developer environment: metadata download, cross-reference
restore, configuration), `xpp_deploy`, `xpp_run_tests`, `fno_operation_status`, and, only with the plugin option
`allowData`, `xpp_request_database_credentials`, `xpp_query_data` (read-only SELECT) and `xpp_reconcile_data`. Long
operations return an operation id that `fno_operation_status` polls. Deploy, sync, tests and database credentials run only
on unified developer environments (OnlineDev), never production. Details: [docs/03](docs/03-cloud-layer.md).

The environment the plugin connects is kept in `%LOCALAPPDATA%\fno-studio\configs` and does not change Visual Studio's
active configuration (registry `CurrentMetadataConfig`) unless `xpp_connect_environment` is told to
(`makeVisualStudioActive`).

## Sign-in

You sign in **only in the browser**: `xpp_sign_in` opens Microsoft's sign-in page (authorization code with PKCE, loopback
redirect `http://localhost`, MSAL Node); afterwards tokens refresh silently from a cache protected with Windows DPAPI in
`%LOCALAPPDATA%\fno-studio\auth`. The plugin never asks for a password, code or token, never uses device code or
username/password, and never runs `az login`. Without a client ID it uses an Azure CLI sign-in you made yourself
(`az account show` must succeed).

The browser sign-in needs a Microsoft Entra **app registration** (plugin options `clientId` and `tenant`):

1. Entra admin center > App registrations > New registration: any name, accounts in this organizational directory.
2. Authentication > Add a platform > Mobile and desktop applications: redirect URI `http://localhost`. Allow public client flows: Yes.
3. API permissions > Add > Dynamics CRM > Delegated > `user_impersonation` (grant admin consent if your tenant requires it).
4. Put the Application (client) ID in the plugin option `clientId` and the tenant ID or domain in `tenant` (`/plugin` > fno-studio > configure).

Whether the plugin should ship a publisher-registered multi-tenant client ID instead is an open decision (see
[docs/03](docs/03-cloud-layer.md#sign-in-client-id-open-decision)).

## Development

```
npm run build        # node scripts/build.js (launcher and fno-cloud bundles) + node scripts/gen-agents.js (agents, skills)
npm run check        # tsc, doc links, bundles and generated files up to date
npm test             # unit tests (fno-cloud: fakes and recorded HTTP, no live environment)
node scripts/e2e.js  # end to end through the launcher (needs a D365FO test configuration; see the script)
node scripts/security-probes.js   # upstream security probes through the launcher
```

Generated files (`plugins/fno-studio/launcher/launcher.js`, `plugins/fno-studio/cloud/cloud.js`, `agents/`, `skills/`) are committed: plugins install from git
without a build step. Never edit them by hand.

Clone with the submodule:

```
git clone --recurse-submodules https://github.com/nazmolla/D365FO-for-Claude.git
npm ci
npm run check
```

## Requirements

Windows, Node 20+, a D365FO development environment or a unified developer environment (UDE) with metadata.

## Rules

Microsoft D365FO assemblies, DebuggerProxy and vsdbg are never redistributed. Metadata changes go only through the
metadata API. Changes need the user's permission and never run against production.

## License

[Apache-2.0](LICENSE)
