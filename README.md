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
plugins/fno-studio/       the plugin: manifest, .mcp.json, launcher bundle, agents, skills, bin/fno-studio
src/launcher/             launcher sources (bundled into plugins/fno-studio/launcher/launcher.js)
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

## Development

```
npm run build        # node scripts/build.js (launcher bundle) + node scripts/gen-agents.js (agents, skills)
npm run check        # tsc, doc links, bundle and generated files up to date
npm test             # unit tests
node scripts/e2e.js  # end to end through the launcher (needs a D365FO test configuration; see the script)
node scripts/security-probes.js   # upstream security probes through the launcher
```

Generated files (`plugins/fno-studio/launcher/launcher.js`, `agents/`, `skills/`) are committed: plugins install from git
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
