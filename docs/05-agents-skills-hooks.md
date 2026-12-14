# 05 Agents, skills, hooks, monitors

## Agents (25 personas)

Single source stays [agent-definitions.js](../upstream/xpp-vscode/scripts/agent-definitions.js). The Claude target is
this repo's `scripts/gen-agents.js` (built in Phase 2; upstream's `build-agents.js` is unchanged), pinned by the
submodule tag:

```
node scripts/gen-agents.js            # plugins/fno-studio/agents/<id>.md, skills/fno-agents, skills/xpp
node scripts/gen-agents.js --check    # CI: fails when a generated file is missing or out of date
```

Claude subagent file per agent (agents are invoked as `fno-studio:<id>`):

```markdown
---
name: developer
description: "<a.description> Give it: <a.hint>."
model: inherit
disallowedTools: <read-only agents only, see below>
---
<a.body, VS Code tool names mapped>

## Rules
<Rules[r] for each rule>

## Not available yet          (only when the text needs a fno-cloud tool)
## Next steps
<handoffs as "suggest the **<name>** agent (`fno-studio:<id>`)">
```

How the generator handles the differences:

| VS Code agent feature | Claude equivalent |
|---|---|
| `handoffs:` buttons | Text in Next steps (subagents cannot hand off directly) |
| `argument-hint` | Folded into `description` |
| VS Code tools `xppDeploy`, `xppRunTests`, `xppQueryData`, `xppReconcileData` | `xpp_deploy`, `xpp_run_tests`, `xpp_query_data`, `xpp_reconcile_data` (fno-cloud, Phase 4) plus a "Not available yet" note until then; sentences with `xppOpenElement` are dropped; any other `xppXxx` name fails the generator |
| `readOnly` agents (reviewer, archaeologist, explainers…) | `disallowedTools`: Write, Edit, NotebookEdit, Bash, PowerShell and the server's write tools (`mcp__plugin_fno-studio_fno-studio__xpp_create_object`, update, delete, apply form pattern, create label, add/remove project items, build, package, set report design). A deny list instead of a `tools:` allow list keeps the ERP MCP server's and future read tools usable. Every server tool must be classified read or write in the generator, so a new upstream tool fails `--check` until it is |
| Routing instructions (`fno-agents.instructions.md`) | Skill `fno-studio:fno-agents` (Claude Code does not load a plugin `CLAUDE.md`) |
| "Live environment via the Dynamics 365 ERP MCP server" rule | Same text; README tells users to add Microsoft's ERP MCP server to Claude Code (not bundled) |

Body text that refers to VS Code UI ("open the designer", "Application Explorer") needs a neutral wording or a
`{vscode: …, claude: …}` variant in `agent-definitions.js`. None is needed in v0.23.1.

## Skills

| Skill | Content | Source |
|---|---|---|
| `fno-studio:xpp` | Rules (tools first, never metadata XML, JSON only, narrow queries, safety) + the guide topic index; points to `xpp_get_guide` | Generated from the topic index of [XppCopilotSystemPrompt.txt](../upstream/xpp-vscode/server/Resources/XppCopilotSystemPrompt.txt) (the full core prompt is the MCP instructions) |
| `fno-studio:fno-agents` | Which agent fits, change rules | generated (above) |
| `fno-studio:build-deploy-test` | Build → package → deploy → sync → run tests loop, stale-deploy rule | new, from 03 |
| `fno-studio:debug` | Debug workflow: pick breakpoints, trigger via SysTest/ERP MCP, wait/inspect/step, always stop; frozen-environment warning | new, from 04 |
| `fno-studio:ude-setup` | Guided UDE setup with the manual fallback | copilot-instructions "UDE setup" + [setup.ts](../upstream/xpp-vscode/src/setup.ts) |
| `fno-studio:wizards` | Batch job, report, workflow, custom service, data entity, table+form: which elements to create, via `xpp_create_object` | [src/scaffolding](../upstream/xpp-vscode/src/scaffolding) (builders are vscode-free; consider exposing them as one MCP tool `xpp_scaffold` instead) |

`xpp_get_guide` stays the place for long guides; skills point to it instead of copying text.

## Hooks (`hooks/hooks.json`)

| Event | Matcher | Purpose |
|---|---|---|
| `PreToolUse` | `xpp_deploy`, `xpp_db_sync`, `xpp_debug_start`, `xpp_query_data`, `xpp_delete_object` | Script checks the environment type (non-production) and asks the user (`permissionDecision: ask`) with a clear summary. Enforces the "changes need permission and never in production" rule instead of only stating it. |
| `PreToolUse` | `Write`/`Edit` on `**/PackagesLocalDirectory/**`, `**/*.xml` under metadata folders | Deny: metadata only through the metadata API (hard rule). |
| `PostToolUse` | `xpp_create_object`, `xpp_update_object` | Run `xpp_validate_object` result check; feed errors back. |
| `SessionStart` | — | Launcher health: config found, server version, signed-in state (one line). |
| `SessionEnd` | — | Stop debug sessions / DebuggerProxy processes (04 safety). |

## Monitors (`monitors/monitors.json`, experimental in Claude Code)

- `fno-operations`: tails `%LOCALAPPDATA%\fno-studio\operations.log` written by `fno-cloud` (deploy/sync/test
  progress and completion).
- `fno-debug`: tails the debug event log (`stopped at …`, `session ended`, `environment frozen for N s`).

Monitors don't start with `claude -p`; tools must work without them (polling tools exist for that).

## Verification

- `node scripts/build-agents.js --check` covers the Claude target.
- `claude plugin validate --strict`.
- Prompt checks: ask a reviewer agent to change code → refuses (read-only tools); ask for deploy on a production
  URL → hook refuses.
