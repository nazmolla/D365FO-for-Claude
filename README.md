# D365FO for Claude

**F&O Studio for Claude**: Dynamics 365 Finance & Operations in **Claude Desktop** and **Claude Code**, for
**functional consultants first**. Investigate processes, setup, data and errors, and use your environment's own metadata
to understand the logic behind them. No Visual Studio or VS Code needed. **Metadata is read-only by default.**

> Status: in development, not released yet. See the [implementation plan](docs/implementation-plan.md).

## What it does

- **Explain the standard**: how a process, table, form, menu item, workflow or batch job works; which code runs when a
  button is pressed; where an error message comes from; what an ISV or your own models change.
- **Security and licenses**: which roles, duties and privileges grant access to a menu item, form or table, what
  license each needs, and drafting role designs.
- **Data questions**: where a field's data comes from, which code writes it, table relations and data entities, data
  dictionaries, Fabric Link and BI planning.
- **Setup and migration preparation**: compare supplied setup snapshots and validate supplied migration rows against
  supplied rules offline. Neither verifies the source environment or performs a change or import.
- **Developer support without writing code**: find the source of a message, inspect extensions and trace a supplied
  `.etl` file back to calls and SQL. The trace can contain other users and sessions; filter it to the relevant scenario.
- **Tests and reconciliations**: create functional test scenarios and use the opt-in read-only data and reconciliation
  tools where supported. The functional investigation skill distinguishes live findings from metadata and hypotheses.
- **Automated test packs** (no RSAT needed): turn Task Recorder recordings (developer `.xml` or RSAT `.axtr`), FDDs and
  test cases into a folder testers run by double-clicking `Run tests.cmd`: Playwright scripts in installed Edge, test
  data in `Test data.xlsx`, and **chained runs** where one run's output (an order number) feeds the next
  (`{{RunId.Output}}`), across F&O and CE/Dataverse. Results as an HTML report and Excel. See
  [Test packs](#test-packs).
  Inspect supplied Task Recorder XML as unverified action hints, and draft skipped Playwright tests from separately
  observed steps and assertions. Inspect local RSAT workbook sections without returning cell values. Opt-in tools
  execute individually approved declarative browser scenarios in installed Edge; recordings are not blindly replayed.
- **OData investigation**: discover entity sets and read bounded, company-scoped rows with `allowData` enabled. Requires
  an active unified developer environment configuration and local PackagesLocalDirectory; production, sandbox and
  shared entities without `dataAreaId` are not supported. Discovery and a bounded company-scoped read are live-verified.
- **Analytics**: explore F&O data relationships, prepare data dictionaries and Fabric plans, and draft Power BI
  semantic models and row-level security for review.

For additional live form and business-process operations, connect Microsoft's **Dynamics 365 ERP MCP server** separately. Metadata does
not prove current setup or record values. Live changes require explicit permission for the specific change and a
confirmed non-production environment; an unknown environment is treated as production.
To check ERP MCP connectivity, set the user environment variable `FNO_STUDIO_ERP_URL` to the intended
`https://<environment>.operations.dynamics.com` origin, restart Claude and ask for `fno_erp_mcp_status`. The check
only initializes and pings the endpoint. With `allowData` enabled, separate read-only tools can search ERP entity
types, inspect entity metadata and query records on the matching, ready unified developer environment. They do not
expose form actions or writes. The plugin's own Azure CLI-backed client is live-verified for entity discovery, metadata
and a one-row, exact-key, company-scoped query. A missing Allowed MCP Clients entry was added separately with explicit
user approval; the plugin tools do not administer client access. This endpoint initializes successfully but does not
implement ping: the status tool reports that limitation explicitly, not a passed ping or an authorization failure.

For guided investigations, use the [functional investigation skill](plugins/fno-studio/skills/functional-investigation/SKILL.md).
It covers errors, traces, security, migration and analytics, and distinguishes live observations from metadata.
The [functional testing skill](plugins/fno-studio/skills/functional-testing/SKILL.md) helps plan approved
non-production browser tests and run approved scenarios; it does not directly convert recordings into scripts or run RSAT.

The plugin still includes optional developer authoring and cloud deployment tools from its earlier design. They are
not needed for the functional workflows above; metadata changes are disabled by default.

## Install

The same plugin serves three surfaces; each loads a different part of it:

| Surface | How you install | What loads |
|---|---|---|
| **Claude Code** 2.1.275+ (terminal, IDE, desktop Code tab) | `/plugin marketplace add nazmolla/D365FO-for-Claude`, then `/plugin install fno-studio@fno-studio` | everything: both MCP servers, 25 agents, skills; options prompted (`/plugin` > configure) |
| **Claude Desktop** (the unified Claude experience: chat and Cowork in one conversation) | sidebar **Plugins** > **Add marketplace** `nazmolla/D365FO-for-Claude`, then add **fno-studio** | both MCP servers (local: they run on your computer while Claude Desktop is open), agents, skills. Desktop has no options dialog for plugins: Claude saves the configuration, project or folders you give it with `fno_configure` in `%LOCALAPPDATA%\fno-studio\settings.json`; Allow changes and business data only you turn on, in that file (see [Settings](#settings)) |
| **Claude Desktop, `.mcpb` extensions** (optional, where plugins aren't available) | `fno-studio-<version>.mcpb` (and `fno-cloud-<version>.mcpb` for environment work) from the releases, under Settings > Extensions; optionally `skills/xpp.zip` under Customize > Skills | the two servers as extensions, with their own settings dialog |

A plugin added in claude.ai/Desktop is saved to your account and also syncs to Claude Code (`/reload-plugins`).

### Prerequisites

| Needed | For | Install (PowerShell) |
|---|---|---|
| Windows | everything | |
| **Node.js 20+ on `PATH`** | the plugin's two MCP servers in Claude Code and Claude Desktop: without it **no F&O Studio tools load**. The `.mcpb` extensions use Claude Desktop's own Node.js instead. | `winget install --id OpenJS.NodeJS.LTS -e` |
| .NET Framework 4.8 | the metadata server (included in current Windows 10 and 11) | [download](https://dotnet.microsoft.com/download/dotnet-framework/net48) |
| **Azure CLI, signed in** | environment, OData, ERP MCP, data and deploy tools | `winget install --id Microsoft.AzureCLI -e`, then `az login` yourself (see [Sign-in](#sign-in)) |
| Microsoft Edge | approved browser tests only | `winget install --id Microsoft.Edge -e` |
| Playwright Core 1.58.2 | approved browser tests from the plugin (already in the `fno-cloud` `.mcpb`) | `npm install --prefix "$env:LOCALAPPDATA\fno-studio\browser" --ignore-scripts playwright-core@1.58.2` |

**You don't have to check these yourself.** When a session starts, the plugin runs a read-only PowerShell check (a
`SessionStart` hook that works even without Node.js) and tells Claude what is missing. Claude names the gaps and offers
to install each one: it installs only after you agree, you accept any Windows admin prompt, and you always sign in to
Azure yourself. After installing Node.js or the Azure CLI, quit and reopen Claude. The
[fno-setup skill](plugins/fno-studio/skills/fno-setup/SKILL.md) (also `dist/skills/fno-setup.zip` for `.mcpb` users)
walks through the same steps and connecting an environment; ask Claude to "set up F&O Studio".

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

## Approved functional actions

These are separate from metadata `allowChanges` and are **off by default**. The host must enable `allowData`, set
`FNO_STUDIO_ALLOW_FUNCTIONAL_CHANGES=true`, and set `FNO_STUDIO_ERP_URL` to the exact active F&O origin. The cloud
`.mcpb` exposes **Enable approval-gated functional actions** and **ERP MCP environment URL** settings.
Every plan and execution checks a matching, ready **OnlineDev** environment; production, sandbox and local AOS are refused.

| Tools | Behavior |
|---|---|
| `xpp_plan_configuration_change` / `xpp_apply_configuration_change` | Preview one keyed company-specific OData record, approve exact before/after values, recheck its ETag, conditionally PATCH and verify selected fields by read-back. |
| `xpp_plan_browser_test` / `xpp_run_browser_test` | Review observed locators, company, menu item, synthetic values, actions and business assertions; run once in fresh installed Edge after manual sign-in. Poll with `fno_operation_status`. |

Planning returns the **exact PowerShell command** to review and approve in **your own interactive terminal**:
`node "<installed-plugin>\cloud\cloud.js" approve <plan-id> [absolute-host-home]`. Claude must not run it or
edit approval files for you. Plans expire after 30 minutes and are single-use, including uncertain or failed execution.
No automatic retry, implicit cleanup or rollback. Inspect actual state and downstream effects before another attempt.
Approval plans remain locally in plain JSON under `%LOCALAPPDATA%\fno-studio\approvals` (or your configured host home);
minimize sensitive values and apply your retention policy.

Browser execution requires installed Microsoft Edge and Playwright Core. The cloud `.mcpb` includes the pinned runtime,
but no browser. Git-plugin users receive an explicit terminal command if it is missing:

```powershell
npm install --prefix "$env:LOCALAPPDATA\fno-studio\browser" --ignore-scripts playwright-core@1.58.2
```

Set synthetic `FNO_TEST_*` values in the server host environment **before planning**. The local approval shows them;
the planning result does not. No saved browser profiles, screenshots or traces. Routing is not an OS security sandbox;
clicks/fills may save immediately. ETag-less entities, record creation/deletion, arbitrary browser scripts, automatic
recording replay and native RSAT execution are not offered by these tools.

Verified: live OData and ERP MCP discovery/metadata/read, an ETag-bound configuration preview with no approval/write, and three read-only
browser origin/company/navigation assertions; an actual Edge fill/click/assertion scenario using the packaged runtime
against a fully intercepted synthetic page. All 136 tests and generated/type/documentation checks pass.
The only live change was the explicitly approved MCP client entry, retained as approved. No business-record PATCH
or completed Claude Desktop installation is claimed.

## Test packs

Ask Claude, for example: *"Turn `C:\Recordings\PO invoice.axtr` and this FDD into automated tests, chained after the
order creation test"*. Claude uses three tools:

| Tool | Does |
|---|---|
| `xpp_recording_to_test_steps` | Reads a Task Recorder `.xml` or `.axtr` and drafts a scenario: recorded inputs become parameters (recorded values as defaults), Copy steps become outputs, Validate steps become checks. Lookups use their recorded value. Grid row picks (recorded only as "row 15") become "find the record by key" steps that Claude completes from the FDD, test case or metadata. |
| `xpp_generate_test_pack` | Writes the pack to a folder you choose: one Playwright script per scenario, `Test data.xlsx` (Settings, Runs with chains and order, one `P_<scenario>` sheet of values per run, Parameters, Outputs, Checks), `Run tests.cmd` and a README. F&O and CE/Dataverse steps can be mixed. Regenerating keeps your workbook. |
| `xpp_read_test_pack` | Reads the pack's design and last results, so Claude can fix a failing step and regenerate. |

Testers fill in `Test data.xlsx` and double-click `Run tests.cmd`. It needs Node.js 20+ and Microsoft Edge, installs
`playwright-core` and `exceljs` once, asks them to type Y for the environment shown and to sign in once (MFA included;
the session is saved under `%LOCALAPPDATA%\fno-studio\test-sessions`). Runs execute chains in dependency order; a run
whose dependency failed is Blocked; outputs are kept, so a single later run can be rerun on its own. Results:
`results\<time>\report.html` and `results.xlsx`, with a screenshot of each failed step.
The tests use the application like a user (they can create and post data): run them on test environments only.
Verified live: a chained two-run pack (find a purchase order, capture its vendor, then find and check that vendor,
with OData checks) passed on a unified developer environment.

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
your az sign-in) and keeps them in memory only, until shortly before they expire. No tool runs `az login` or signs you
out: when az is missing or not signed in, the tools answer `NOT SIGNED IN` and tell you to run `az login`.
The plugin never asks for a password, code or token. `fno_status` shows the account (never a token).
For another tenant, sign in explicitly with `az login --tenant <tenant-id> --allow-no-subscriptions` in your own terminal;
a valid token from the wrong tenant can still return 401. Browser test sign-in is separate from Azure CLI sign-in.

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

Generated files (`plugins/fno-studio/launcher/launcher.js`, `plugins/fno-studio/cloud/cloud.js`, `agents/`,
`skills/xpp/`, `skills/fno-agents/`, `desktop/skills/`, the desktop manifests' tool lists) are committed: plugins install
from git without a build step. Never edit generated files by hand. The two functional skills are authored under the
plugin and copied to Desktop by the generator.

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