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
  best practice, packages, and F&O Studio for VS Code's commands as tools: the wizards, rename, duplicate, add to
  privilege, designer edits, labels import/export, models, project export/import, checkpoints, review my changes and the
  pre-deploy checklist, test generation. Visual designers become text and images (element tree, form preview as an image,
  ERD as Mermaid). What maps to what: [docs/09](docs/09-parity.md); the debugger stays in VS Code (licence, [docs/04](docs/04-debugger.md)).

Companion: for live data and forms in the running environment, add Microsoft's **Dynamics 365 ERP MCP server** next to
it; F&O Studio answers from the metadata, the ERP MCP server from the live application.

## Install

The same plugin serves three surfaces; each loads a different part of it:

| Surface | How you install | What loads |
|---|---|---|
| **Claude Code** 2.1.275+ (terminal, IDE, desktop Code tab) | `/plugin marketplace add nazmolla/D365FO-for-Claude`, then `/plugin install fno-studio@fno-studio` | everything: both MCP servers, 25 agents, skills; options prompted (`/plugin` > configure) |
| **Claude Desktop** (the unified Claude experience: chat and Cowork in one conversation) | sidebar **Plugins** > **Add marketplace** `nazmolla/D365FO-for-Claude`, then add **fno-studio** | both MCP servers (local: they run on your computer while Claude Desktop is open), agents, skills. Desktop has no options dialog for plugins: Claude saves the configuration, project or folders you give it with `fno_configure` in `%LOCALAPPDATA%\fno-studio\settings.json`; Allow changes and business data only you turn on, in that file (see [Settings](#settings)) |
| **Claude Desktop, `.mcpb` extensions** (optional, where plugins aren't available) | `fno-studio-<version>.mcpb` (and `fno-cloud-<version>.mcpb` for environment work) from the releases, under Settings > Extensions; optionally `skills/xpp.zip` under Customize > Skills | the two servers as extensions, with their own settings dialog |

A plugin added in claude.ai/Desktop is saved to your account and also syncs to Claude Code (`/reload-plugins`).

Requirements: Windows; **Node.js 20 or later on `PATH`** for the plugin's servers in Claude Code and Claude Desktop (the
native Claude Code installer doesn't bring it; whether Desktop uses its own Node for plugin servers is not verified, so
install it); the `.mcpb` extensions run on the Node.js that ships with Claude Desktop. For the environment tools: the
**Azure CLI, signed in** (`az login` in your own terminal, see [Sign-in](#sign-in)).

## Settings

The plugin's `.mcp.json` passes no options (Claude Desktop drops a plugin MCP server whose configuration references
`${user_config.*}`). Both servers read each option, first one set wins, from:

1. `CLAUDE_PLUGIN_OPTION_<KEY>` (Claude Code's name for a plugin option, the key uppercased: `CLAUDE_PLUGIN_OPTION_ALLOWCHANGES`;
   `CLAUDE_PLUGIN_OPTION_ALLOW_CHANGES` is accepted too);
2. `FNO_STUDIO_*` variables (the `.mcpb` extensions set these from their own settings);
3. Claude Code's saved plugin options (`pluginConfigs` in `~/.claude/settings.json`, written by `/config` or `/plugin` >
   configure; read only, and only when Claude Code starts the plugin);
4. the F&O Studio settings file `%LOCALAPPDATA%\fno-studio\settings.json` (`FNO_STUDIO_HOME` moves the folder);
5. the defaults: read-only, no business data, configuration found automatically.

Keys: `config`, `project`, `rules`, `packagesFolder`, `customFolder`, `xrefServer`, `xrefDatabase`, `allowChanges`,
`allowData`. The fno-cloud tool `fno_configure` writes the path keys after checking them (files and folders must exist);
it refuses `allowChanges` and `allowData`, which only you set, by editing the file:

```json
{
  "config": "C:\\Users\\me\\AppData\\Local\\Microsoft\\Dynamics365\\XPPConfig\\myorg___10.0.2345.6.json",
  "allowChanges": true
}
```

`fno_status` shows every value and where it came from. The metadata server reads the settings when it starts: after a
change, quit and reopen Claude Desktop (Claude Code: a new session or `/mcp`).

## Two ways to start

1. **Connect to your environment**: the fno-cloud tool `xpp_connect_environment` downloads the metadata of a unified
   developer environment and sets it up as the plugin's active environment (`xpp_select_environment` picks one already
   on this machine), as F&O Studio for VS Code and Visual Studio do; it leaves Visual Studio's active configuration alone
   unless asked. A configuration Visual Studio or VS Code registered is picked up as is (registry `CurrentMetadataConfig`,
   or the local AOS of a cloud-hosted/VHD environment).
2. **Give the folders**: set **PackagesLocalDirectory** (`packagesFolder`; on Claude Desktop tell Claude, which saves it with
   `fno_configure`) (required), and optionally your **custom metadata folder** and the
   **cross-reference database** (server and name). F&O Studio writes its own configuration under
   `%LOCALAPPDATA%\fno-studio\configs` and never touches the registry or Microsoft's XPPConfig folder. Without the
   cross-reference database everything works except where-used answers, which say so.

An XPPConfig file or configuration name (option `config` or `XPP_CONFIG`) also works. Order: `config` option, folders,
the plugin's active environment (`xpp_connect_environment` / `xpp_select_environment`), `XPP_CONFIG`, registry, local
AOS; with none of them the server explains both ways. With only folders (folders-only mode) the fno-cloud environment
tools answer NOT AVAILABLE: there is no environment behind them.

## Read-only by default

The server starts with `--read-only`: the ten change tools (create, update, delete, apply form pattern, labels, project
items, build, package, report design) and the plugin's own change tools (wizards, rename, designer edits...) are not listed
 and refused if called. Turn on **Allow changes** (Claude Desktop:
`"allowChanges": true` in `%LOCALAPPDATA%\fno-studio\settings.json`, or the `.mcpb` extension's settings; Claude Code: option
`allowChanges` in `/config` or `/plugin`) to make changes: custom models only, with your permission, never in production.

## Repository

```
docs/                     design docs 01-09 (09: parity with F&O Studio for VS Code) and the implementation plan
upstream/xpp-vscode/      git submodule: F&O Studio (core, server tools, agent definitions)
.claude-plugin/           marketplace "fno-studio"
plugins/fno-studio/       the plugin (Claude Code, Claude Desktop): manifest, .mcp.json, launcher and fno-cloud bundles, agents, skills (no bin/: claude.ai and Desktop refuse it)
desktop/                  Claude Desktop: manifest.json (fno-studio .mcpb), fno-cloud/manifest.json (fno-cloud .mcpb), skills/xpp (generated), build.js
src/shared/               what the launcher and fno-cloud share (options and settings file, folders-only mode, host)
src/launcher/             launcher sources (bundled into plugins/fno-studio/launcher/launcher.js); studio/: the plugin's own tools on the fno-studio server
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
`%LOCALAPPDATA%\fno-studio\server`, and starts it. Between Claude and the server it adds the plugin's own tools (F&O Studio for VS Code's commands,
[docs/09](docs/09-parity.md)), which it answers through the same server process. The fno-cloud tool `fno_status` shows what it resolved, the mode,
the server version and the Azure CLI account; in a terminal, `node <plugin folder>/launcher/launcher.js status` shows the same.

## Environment tools (fno-cloud)

The second MCP server, `fno-cloud` (`node cloud/cloud.js`), works on the environment, not the metadata:
`fno_status`, `fno_configure` (saves settings, see [Settings](#settings)), `xpp_environments`, `xpp_select_environment`, `xpp_environment_status`,
`xpp_connect_environment` (sets this machine up for a unified developer environment: metadata download, cross-reference
restore, configuration), `xpp_deploy`, `xpp_run_tests`, `fno_operation_status`, and, only with the plugin option
`allowData`, `xpp_request_database_credentials`, `xpp_query_data` (read-only SELECT), `xpp_reconcile_data`, `xpp_database_insights`,
`xpp_explain_plan` and `xpp_forget_database_credentials`; `xpp_application_versions` lists and (confirmed) deletes old application versions. Long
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