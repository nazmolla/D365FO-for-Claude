# F&O Studio for Claude: porting plans

Plans for bringing F&O Studio's AI tooling to **Claude Desktop and Claude Code**, without VS Code: completely
independent of VS Code and the extension, for **functional consultants first** (developers keep F&O Studio for VS Code
for designers), **read-only by default**.
The source of everything ported here is the VS Code extension in [../upstream/xpp-vscode](../upstream/xpp-vscode)
(version 0.17.1 when these plans were written; the submodule is now pinned to v0.23.2, see the [implementation plan](implementation-plan.md) for the current facts).

## Scope

- **In**: every AI-facing capability: the 47 MCP tools, the cloud operations (deploy, DB sync, SysTest, data,
  UDE setup), the 25 agent personas, the core prompt and guide, and an AI-driven X++ debugger.
- **Out**: pure UI (explorers, editors, pickers, status bar, `xpp_open_element`). Designers and previews get a conversational
  equivalent instead (element tree as text, form preview as an image, ERD as Mermaid): [09](09-parity.md). The debugger is
  out for licence reasons ([04](04-debugger.md#finding-2026-12-14-licence)).

## Documents

| # | Plan | What it covers |
|---|---|---|
| 01 | [Architecture](01-architecture.md) | Target layout, what is reused as is, what is extracted, the Claude plugin components used |
| 02 | [Plugin packaging](02-plugin-packaging.md) | `plugin.json`, `.mcp.json`, launcher, `userConfig`, environment/project discovery |
| 03 | [Cloud layer](03-cloud-layer.md) | Auth without VS Code, deploy, DB sync, SysTest, JIT SQL data access, UDE setup |
| 04 | [Debugger](04-debugger.md) | AI-driven debugging: DAP over DebuggerProxy, the vsdbg handshake/licence blocker, the options and the spike |
| 05 | [Agents, skills, hooks](05-agents-skills-hooks.md) | Generating Claude subagents from the same definitions, skills, permission hooks, monitors |
| 06 | [Distribution and release](06-distribution-release.md) | Shipping the server binaries, marketplace, signing, CI |
| 07 | [Roadmap and risks](07-roadmap-risks.md) | Phases, estimates, decisions, risks |
| 08 | [Claude Desktop](08-claude-desktop.md) | The .mcpb bundle, what Desktop supports, how agents' value reaches Desktop users |
| 09 | [Parity](09-parity.md) | Every capability of F&O Studio for VS Code and its plugin equivalent (tools added on ws/parity), the debugger finding |
| — | [Implementation plan](implementation-plan.md) | Approved phase-by-phase plan for this repo |

## Summary

| Area | Portable without VS Code? | Work |
|---|---|---|
| 47 MCP tools ([Tools.json](../upstream/xpp-vscode/server/Resources/Tools.json)) | Yes, as is (stdio) | Launcher only |
| Agent personas ([agent-definitions.js](../upstream/xpp-vscode/scripts/agent-definitions.js)) | Yes | New output format in the generator |
| Deploy / DB sync / SysTest / data / UDE setup | Yes, after extraction | Replace VS Code auth, move out of `vscode` code |
| Debugger on UDE | Probably not without VS Code (vsdbg handshake + licence) | Spike first; fallback: VS Code as a background debug host |
| Debugger on local AOS (CHE/VHD) | No (vsdbg licence, no open .NET Framework DAP engine) | Not planned |
| UI (designers, panels, explorers) | No, and not needed | None |

## Conventions for this folder

- Paths to the extension are relative: `../upstream/xpp-vscode/...`.
- The hard rules of the extension still apply to the plugin: never redistribute Microsoft D365FO assemblies,
  metadata changes only through the metadata API, bounded tool output, changes only with permission and never in
  production. See [copilot-instructions.md](../upstream/xpp-vscode/.github/copilot-instructions.md).
