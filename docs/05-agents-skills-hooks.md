# 05 Agents, skills, hooks, monitors

## Agents (24 personas)

Single source stays [agent-definitions.js](../upstream/xpp-vscode/scripts/agent-definitions.js). Extend
[build-agents.js](../upstream/xpp-vscode/scripts/build-agents.js) with a second target:

```
node scripts/build-agents.js                    # VS Code (today): agents/*.agent.md, package.json contributions
node scripts/build-agents.js --target claude    # plugin: <plugin>/agents/<id>.md, <plugin>/skills/fno-agents/SKILL.md
node scripts/build-agents.js --check            # checks both targets
```

Claude subagent file per agent:

```markdown
---
name: developer
description: <a.description> Use for <a.hint>.
tools: <list built from the agent's read-only flag, see below>
model: inherit
---
<a.body>

## Rules
<Rules[r] for each rule>

## Next steps
<handoffs as "suggest @agent-fno-studio:<id>">
```

Differences to handle in the generator:

| VS Code agent feature | Claude equivalent |
|---|---|
| `handoffs:` buttons | Text: "when done, suggest `@agent-fno-studio:<id>`" (Claude subagents cannot hand off directly) |
| `argument-hint` | Folded into `description` |
| Tool names (`xppOpenElement`, `xppRunTests`, `xppQueryData`, VS Code built-ins) | MCP names `mcp__plugin_fno-studio_fno-studio__xpp_*` and `mcp__plugin_fno-studio_fno-cloud__xpp_*`; drop `xpp_open_element` and mentions of panels/views in bodies via a per-target text filter |
| `readOnly` agents (reviewer, archaeologist, explainers…) | `tools:` limited to read tools (no `xpp_create_*`, `xpp_update_object`, `xpp_delete_object`, `xpp_deploy`, `xpp_db_sync`, Write/Edit/Bash) |
| Routing instructions (`fno-agents.instructions.md`) | Skill `fno-studio:fno-agents` (Claude Code does not load a plugin `CLAUDE.md`) |
| "Live environment via the Dynamics 365 ERP MCP server" rule | Same text; README tells users to add Microsoft's ERP MCP server to Claude Code (not bundled) |

Body text that refers to VS Code UI ("open the designer", "Application Explorer") needs a neutral wording or a
`{vscode: …, claude: …}` variant in `agent-definitions.js`. Keep the variants few.

## Skills

| Skill | Content | Source |
|---|---|---|
| `fno-studio:xpp` | X++ / D365FO system prompt | [XppCopilotSystemPrompt.txt](../upstream/xpp-vscode/server/Resources/XppCopilotSystemPrompt.txt) (also sent as MCP instructions) |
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
