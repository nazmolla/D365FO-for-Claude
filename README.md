# D365FO for Claude

F&O Studio for **Claude Code**: Dynamics 365 Finance & Operations X++ development as a Claude Code plugin.
Metadata, cross-references, build, deploy, database sync, SysTest, debugging and the F&O Studio agents, without VS Code.

> Status: in development. Nothing is installable yet. See the [implementation plan](docs/implementation-plan.md).

It is a second host of [F&O Studio](https://github.com/nazmolla/xpp-vscode) (the VS Code extension), reusing:

- the F&O Studio MCP server (`XppVsCode.Server.exe`, 38 tools), downloaded from the extension's releases and verified
  by SHA-256; never committed here;
- `@fno-studio/core` (deploy, DB sync, SysTest, data access, UDE setup) from `xpp-vscode/core`;
- the agent definitions, generated into Claude subagents.

## Repository

```
docs/                     design docs 01–07 and the implementation plan
upstream/xpp-vscode/      git submodule: F&O Studio (core, server tools, agent definitions)
plugins/fno-studio/       the plugin (from phase 2)
scripts/                  build and check scripts
```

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
