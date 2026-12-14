# D365FO for Claude

**F&O Studio for Claude**: Dynamics 365 Finance & Operations in **Claude Desktop** and **Claude Code**, for
**functional consultants first**. Ask how the standard works and get answers from your environment's own metadata, read
the way Microsoft's development tools read it. No Visual Studio or VS Code needed. **Read-only by default.**

> Status: in development, not released yet. See the [implementation plan](docs/implementation-plan.md).

## What it does

- **Explain the standard**: how a process, table, form, menu item, workflow or batch job works; which code runs when a
  button is pressed; where an error message comes from; what an ISV or your own models change.
- **Security and licenses**: which roles, duties and privileges grant access to a menu item, form or table, what
  license each needs, and drafting role designs.
- **Data questions**: where a field's data comes from, which code writes it, table relations and data entities, data
  dictionaries, Fabric Link and BI planning.
- **Tests and reconciliations**: test scenarios from the standard's logic; reconciliations and data tests with the
  cloud tools (deploy, database sync, SysTest, data, reconcile: the fno-cloud server).
- **Developers** (with **Allow changes** on): create and change elements in custom models, labels, projects, build,
  best practice, packages. Developers who want designers keep F&O Studio for VS Code.

Companion: for live data and forms in the running environment, add Microsoft's **Dynamics 365 ERP MCP server** next to
it; F&O Studio answers from the metadata, the ERP MCP server from the live application.

## Install

The same plugin serves three surfaces; each loads a different part of it:

| Surface | How you install | What loads |
|---|---|---|
| **Claude Code** 2.1.275+ (terminal, IDE, desktop Code tab) | `/plugin marketplace add nazmolla/D365FO-for-Claude`, then `/plugin install fno-studio@fno-studio` | everything: both MCP servers, 25 agents, skills; options prompted (`/plugin` > configure) |
| **Cowork in Claude Desktop** | Customize > Plugins > Add > **Add marketplace** `nazmolla/D365FO-for-Claude`, then add **fno-studio** | both MCP servers (local: only in a Cowork session on your computer), agents, skills. Cowork doesn't prompt for options: the defaults apply (read-only, no business data, configuration from the connected environment or Visual Studio's) |
| **Claude Desktop chat** | the `.mcpb` extensions from the releases: `fno-studio-<version>.mcpb` (and `fno-cloud-<version>.mcpb` for environment work), opened or installed under Settings > Extensions; optionally `skills/xpp.zip` under Customize > Skills | chat skips a plugin's local MCP servers and agents (only its skills load), so the extensions bring the two servers, with their own settings |

A plugin added in claude.ai/Desktop is saved to your account and also syncs to Claude Code (`/reload-plugins`).

Requirements: Windows; **Node.js 20 or later on `PATH`** for the plugin's servers in Claude Code and Cowork (the native
Claude Code installer doesn't bring it; whether Cowork uses Desktop's own Node for plugin servers is not verified, so
install it); the `.mcpb` extensions run on the Node.js that ships with Claude Desktop. For the environment tools: the
**Azure CLI, signed in** (`az login` in your own terminal, see [Sign-in](#sign-in)).

## Two ways to start

1. **Connect to your environment**: the fno-cloud tool `xpp_connect_environment` downloads the metadata of a unified
   developer environment and sets it up as the plugin's active environment (`xpp_select_environment` picks one already
   on this machine), as F&O Studio for VS Code and Visual Studio do; it leaves Visual Studio's active configuration alone
   unless asked. A configuration Visual Studio or VS Code registered is picked up as is (registry `CurrentMetadataConfig`,
   or the local AOS of a cloud-hosted/VHD environment).
2. **Give the folders**: set **PackagesLocalDirectory** (required), and optionally your **custom metadata folder** and the
   **cross-reference database** (server and name). F&O Studio writes its own configuration under
   `%LOCALAPPDATA%\fno-studio\configs` and never touches the registry or Microsoft's XPPConfig folder. Without the
   cross-reference database everything works except where-used answers, which say so.

An XPPConfig file or configuration name (option `config` or `XPP_CONFIG`) also works. Order: `config` option, folders,
the plugin's active environment (`xpp_connect_environment` / `xpp_select_environment`), `XPP_CONFIG`, registry, local
AOS; with none of them the server explains both ways. With only folders (folders-only mode) the fno-cloud environment
tools answer NOT AVAILABLE: there is no environment behind them.

## Read-only by default

The server starts with `--read-only`: the ten change tools (create, update, delete, apply form pattern, labels, project
items, build, package, report design) are not listed and refused if called. Turn on **Allow changes** (Claude Desktop:
the extension's settings; Claude Code: option `allowChanges` in `/config` or `/plugin`) to make changes: custom models
only, with your permission, never in production.

## Repository

```
docs/                     design docs 01-08 and the implementation plan
upstream/xpp-vscode/      git submodule: F&O Studio (core, server tools, agent definitions)
.claude-plugin/           marketplace "fno-studio"
plugins/fno-studio/       the plugin (Claude Code, Cowork): manifest, .mcp.json, launcher and fno-cloud bundles, agents, skills (no bin/: claude.ai and Cowork refuse it)
desktop/                  Claude Desktop: manifest.json (fno-studio .mcpb), fno-cloud/manifest.json (fno-cloud .mcpb), skills/xpp (generated), build.js
src/shared/               what the launcher and fno-cloud share (folders-only mode, host)
src/launcher/             launcher sources (bundled into plugins/fno-studio/launcher/launcher.js)
src/cloud/                fno-cloud sources (bundled into plugins/fno-studio/cloud/cloud.js)
scripts/                  build, gen-agents, e2e, security-probes, check-docs
test/                     unit tests
```

## Try it locally

```
claude --plugin-dir ./plugins/fno-studio
```

The MCP server `fno-studio` starts `node launcher/launcher.js serve`, which resolves the metadata (see above), the
project (option `project`, `XPP_PROJECT`, or the first `*.rnrproj` in the folder) and the team rules
(`.xpp/agent-rules.md`), downloads the pinned F&O Studio server release on first use (SHA-256 checked) into
`%LOCALAPPDATA%\fno-studio\server`, and starts it. The fno-cloud tool `fno_status` shows what it resolved, the mode,
the server version and the Azure CLI account; in a terminal, `node <plugin folder>/launcher/launcher.js status` shows the same.

## Environment tools (fno-cloud)

The second MCP server, `fno-cloud` (`node cloud/cloud.js`), works on the environment, not the metadata:
`fno_status`, `xpp_environments`, `xpp_select_environment`, `xpp_environment_status`,
`xpp_connect_environment` (sets this machine up for a unified developer environment: metadata download, cross-reference
restore, configuration), `xpp_deploy`, `xpp_run_tests`, `fno_operation_status`, and, only with the plugin option
`allowData`, `xpp_request_database_credentials`, `xpp_query_data` (read-only SELECT) and `xpp_reconcile_data`. Long
operations return an operation id that `fno_operation_status` polls. Deploy, sync, tests and database credentials run only
on unified developer environments (OnlineDev), never production. Details: [docs/03](docs/03-cloud-layer.md).

The environment the plugin connects is kept in `%LOCALAPPDATA%\fno-studio\configs` and does not change Visual Studio's
active configuration (registry `CurrentMetadataConfig`) unless `xpp_connect_environment` is told to
(`makeVisualStudioActive`).

## Sign-in

The environment tools use **your own Azure CLI sign-in**: run `az login` once in a terminal (you sign in in your
browser). fno-cloud gets tokens with `az account get-access-token --resource <environment>` (the account and tenant of
your az sign-in) and keeps them in memory only, until shortly before they expire. No tool ever signs in, signs out or
opens a browser: when az is missing or not signed in, the tools answer `NOT SIGNED IN` and tell you to run `az login`.
The plugin never asks for a password, code or token. `fno_status` shows the account (never a token).

Just-in-time database credentials (`xpp_request_database_credentials`, with `allowData`) are kept in fno-cloud's memory
only, never on disk: after Claude restarts the MCP servers, request them again.

Deferred: a sign-in of the plugin's own (an own or multi-tenant app registration) is a later decision
([docs/03](docs/03-cloud-layer.md#sign-in)).

## Development

```
npm run build        # node scripts/build.js (launcher and fno-cloud bundles) + node scripts/gen-agents.js (agents, skills)
npm run check        # tsc, doc links, bundles, generated files and the desktop manifests up to date
npm test             # unit tests (fno-cloud: fakes and recorded HTTP, no live environment)
npm run desktop      # dist/fno-studio-<ver>.mcpb, dist/fno-cloud-<ver>.mcpb and dist/skills/xpp.zip (official mcpb CLI; unsigned)
node scripts/e2e.js  # end to end through the launcher (needs a D365FO test configuration; see the script)
node scripts/security-probes.js   # upstream security probes through the launcher
```

Generated files (`plugins/fno-studio/launcher/launcher.js`, `plugins/fno-studio/cloud/cloud.js`, `agents/`, `skills/`,
`desktop/skills/`, the desktop manifests' tool lists) are committed: plugins install from git without a build step. Never
edit them by hand.

Clone with the submodule:

```
git clone --recurse-submodules https://github.com/nazmolla/D365FO-for-Claude.git
npm ci
npm run check
```

## Requirements

Windows; a D365FO unified developer environment's downloaded metadata or a cloud-hosted/VHD environment; Claude
Desktop, or Claude Code with Node.js 20+ on `PATH`; for the environment tools the Azure CLI, signed in.

## Rules

Microsoft D365FO assemblies, DebuggerProxy and vsdbg are never redistributed. Metadata is read and changed only through
the metadata API. Changes need the user's permission and never run against production. Sign-in is the user's own Azure
CLI sign-in; no tool signs in.

## License

[Apache-2.0](LICENSE)