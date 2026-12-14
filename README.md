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
  coming cloud tools (deploy, database sync, SysTest, data, reconcile: the fno-cloud server, in development).
- **Developers** (with **Allow changes** on): create and change elements in custom models, labels, projects, build,
  best practice, packages. Developers who want designers keep F&O Studio for VS Code.

Companion: for live data and forms in the running environment, add Microsoft's **Dynamics 365 ERP MCP server** next to
it; F&O Studio answers from the metadata, the ERP MCP server from the live application.

## Install

**Claude Desktop** (chat and Cowork on Windows): download `fno-studio-<version>.mcpb` from the releases and open it
(or Settings > Extensions > Install extension), then fill in the settings. Optionally upload `skills/xpp.zip` under
Customize > Skills. Claude Desktop ships its own Node.js; nothing else to install.

**Claude Code** (Claude Code 2.1.275 or later):

```
/plugin marketplace add nazmolla/D365FO-for-Claude
/plugin install fno-studio@fno-studio
```

Claude Code runs the plugin's server with `node`: Node.js 20 or later must be on `PATH` (the native Claude Code installer
does not provide it; an npm install of Claude Code already has it).

## Two ways to start

1. **Connect to your environment**: the F&O Studio setup tool (coming with the fno-cloud server) downloads the metadata
   of a unified developer environment and registers it, as F&O Studio for VS Code and Visual Studio already do. A
   configuration they registered is picked up as is (registry `CurrentMetadataConfig`, or the local AOS of a
   cloud-hosted/VHD environment).
2. **Give the folders**: set **PackagesLocalDirectory** (required), and optionally your **custom metadata folder** and the
   **cross-reference database** (server and name). F&O Studio writes its own configuration under
   `%LOCALAPPDATA%\fno-studio\configs` and never touches the registry or Microsoft's XPPConfig folder. Without the
   cross-reference database everything works except where-used answers, which say so.

An XPPConfig file or configuration name (option `config` or `XPP_CONFIG`) also works. Order: `config` option, folders,
`XPP_CONFIG`, registry, local AOS; with none of them the server explains both ways.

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
plugins/fno-studio/       the Claude Code plugin: manifest, .mcp.json, launcher bundle, agents, skills, bin/fno-studio
desktop/                  Claude Desktop: manifest.json (.mcpb), skills/xpp (generated), build.js
src/launcher/             launcher sources (bundled into plugins/fno-studio/launcher/launcher.js)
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
`%LOCALAPPDATA%\fno-studio\server`, and starts it. `fno-studio status` shows what it resolved and the mode.

## Development

```
npm run build        # node scripts/build.js (launcher bundle) + node scripts/gen-agents.js (agents, skills)
npm run check        # tsc, doc links, bundle, generated files and desktop/manifest.json up to date
npm test             # unit tests
npm run desktop      # dist/fno-studio-<ver>.mcpb and dist/skills/xpp.zip (official mcpb CLI; unsigned)
node scripts/e2e.js  # end to end through the launcher (needs a D365FO test configuration; see the script)
node scripts/security-probes.js   # upstream security probes through the launcher
```

Generated files (`plugins/fno-studio/launcher/launcher.js`, `agents/`, `skills/`, `desktop/skills/`) are committed:
plugins install from git without a build step. Never edit them by hand.

Clone with the submodule:

```
git clone --recurse-submodules https://github.com/nazmolla/D365FO-for-Claude.git
npm ci
npm run check
```

## Requirements

Windows; a D365FO unified developer environment's downloaded metadata or a cloud-hosted/VHD environment; Claude
Desktop, or Claude Code with Node.js 20+ on `PATH`.

## Rules

Microsoft D365FO assemblies, DebuggerProxy and vsdbg are never redistributed. Metadata is read and changed only through
the metadata API. Changes need the user's permission and never run against production. Sign-in happens only in the
browser.

## License

[Apache-2.0](LICENSE)