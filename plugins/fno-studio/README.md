# F&O Studio (Claude plugin: Claude Desktop and Claude Code)

Dynamics 365 Finance & Operations for **functional consultants first**: investigate processes, setup, records and
errors, supported by your environment's metadata. No Visual Studio or VS Code needed. **Metadata is read-only by default.**

- **Explain the standard**: processes, tables, forms, menu items, workflows, batch jobs; where a message comes from.
- **Security and licenses**: roles, duties, privileges, the license each needs.
- **Data questions**: where data comes from, which code writes it, relations, entities, data dictionaries, Fabric/BI.
- **Setup and migration**: compare supplied snapshots and validate migration rows against supplied rules offline;
  neither connects to an environment nor performs a change or import.
- **Technical investigation**: find message sources, inspect extensions, and analyze a supplied `.etl` trace.
- **Tests and reconciliations**: functional scenarios and opt-in read-only data and reconciliation tools where supported.
- **Automated test packs**: Task Recorder recordings (`.xml`, `.axtr`), FDDs and test cases become a folder testers
  double-click (`Run tests.cmd`): Playwright in Edge, data in Excel, chained runs across F&O and CE
  (`xpp_recording_to_test_steps`, `xpp_generate_test_pack`, `xpp_read_test_pack`).
- **OData**: opt-in entity discovery and bounded, company-scoped reads on unified developer environments with a local
  configuration and PackagesLocalDirectory. Discovery and a bounded company read are live-verified;
  entities without `dataAreaId` are unsupported.
- **Analytics**: data dictionaries, Fabric planning and draft Power BI semantic models.
- **Agents and skills**: functional explainer, fit-gap, security, role designer, test scenarios and data investigator;
  the functional investigation skill combines these with technical evidence.

The plugin also retains optional developer authoring and deployment tools from its earlier design. Metadata changes
are disabled by default. Live forms and processes require a separate Dynamics 365 ERP MCP connection; ask for explicit
permission for each change and change only confirmed non-production environments.

To check ERP MCP connectivity, set the user environment variable `FNO_STUDIO_ERP_URL` to the intended
`https://<environment>.operations.dynamics.com` origin, restart Claude and ask for `fno_erp_mcp_status`. It only
initializes and pings the endpoint. With `allowData` enabled, the plugin also exposes read-only entity search, metadata
and bounded record queries for the matching, ready unified developer environment. The `.mcpb` extension offers an
ERP MCP environment URL setting instead of the environment variable. Azure CLI authentication and endpoint
compatibility are client-specific. After a separately and explicitly approved Allowed MCP Clients entry was added,
the plugin's own client passed live discovery, metadata inspection and a one-row exact-key company query.
This endpoint initializes but does not implement ping; status reports that limitation explicitly.
The plugin tools do not administer Allowed MCP Clients.

## Install

Claude Code (2.1.275+):

```
/plugin marketplace add nazmolla/D365FO-for-Claude
/plugin install fno-studio@fno-studio
```

Claude Desktop (the unified Claude experience, where chat and Cowork are one conversation): in the sidebar open
**Plugins** > **Add marketplace** `nazmolla/D365FO-for-Claude`, then add **fno-studio**. Its two MCP servers run on your
computer while Claude Desktop is open. Desktop has no options dialog for plugins: tell Claude the configuration, project
or folders and it saves them with `fno_configure`, or edit the settings file yourself (see below). A plugin added there
also syncs to Claude Code.

**Prerequisites**: Windows, **Node.js 20+ on `PATH`** (both MCP servers need it; the native Claude Code installer
doesn't bring it), .NET Framework 4.8 (in current Windows), the **Azure CLI, signed in** for the environment tools
(`az login` once in your own terminal; you sign in in your browser), and Microsoft Edge plus Playwright Core only for
approved browser tests. At session start a read-only PowerShell hook (it runs even without Node.js) tells Claude what
is missing; Claude offers to install each item and does so only after you agree. You always sign in yourself; after
installing Node.js or the Azure CLI, quit and reopen Claude. The `fno-setup` skill has the commands and connects an
environment. No tool signs you in; `fno_status` shows the account.

## Options

| Option | Meaning |
|---|---|
| `packagesFolder` | Folders mode: PackagesLocalDirectory (required for folders mode) |
| `customFolder` | Folders mode: your custom metadata folder (optional) |
| `xrefServer`, `xrefDatabase` | Folders mode: the cross-reference database (optional; without it where-used is unavailable) |
| `config` | Instead of folders: an XPPConfig file or configuration name |
| `project` | The `.rnrproj` to work in (default: the first one in the folder) |
| `rules` | Team rules file (default: `.xpp/agent-rules.md`) |
| `allowChanges` | Off (default): read-only. On: the change tools are available |
| `allowData` | Off (default). On: the read-only business data tools of `fno-cloud` (UDEs only, never production; database credentials are kept in memory only and requested again after a restart) |

Where the values come from, first one set wins: Claude Code's plugin options (`/config`, F&O Studio, or `/plugin` >
F&O Studio > configure), the Claude Desktop `.mcpb` extension's settings, then the F&O Studio settings file
`%LOCALAPPDATA%\fno-studio\settings.json`, then the defaults. `fno_status` shows each value and where it came from.

The settings file is how Claude Desktop sets options. `fno_configure` (a `fno-cloud` tool) writes the paths there after
checking them: `config`, `project`, `rules`, `packagesFolder`, `customFolder`, `xrefServer`, `xrefDatabase`
(an empty value clears one). It never turns on `allowChanges` or `allowData`: only you do, by editing the file, e.g.

```json
{
  "config": "C:\\Users\\me\\AppData\\Local\\Microsoft\\Dynamics365\\XPPConfig\\myorg___10.0.2345.6.json",
  "allowChanges": true,
  "allowData": false
}
```

The metadata server reads the file when it starts: after a change, quit and reopen Claude Desktop (Claude Code: a new
session or `/mcp`).

Order: `config`, then the folders, then the environment the cloud tools connected or selected
(`xpp_connect_environment` / `xpp_select_environment`), then `XPP_CONFIG`, then the configuration F&O Studio for VS Code
or Visual Studio registered, then the local AOS; otherwise the server explains how to connect or which folders to give.
Folders mode writes its own configuration under `%LOCALAPPDATA%\fno-studio\configs` (never the registry or Microsoft's
XPPConfig folder). With only folders (no `config`) there is no environment: the `fno-cloud` environment tools answer
NOT AVAILABLE.

The `fno_status` tool shows the configuration, project, rules, mode, server version and Azure CLI account (ask "F&O
Studio status"). In a terminal: `node <plugin folder>/launcher/launcher.js status`.

## Offline setup and migration checks

The text-input checks accept records supplied in the conversation; they do not capture setup or read files themselves.
The separate RSAT inspector reads only the approved local workbook path. These tools work without a metadata installation
or environment connection:

- `xpp_compare_setup` compares two labeled snapshots of the same entity. Supply a unique business key and the fields to
  compare, or an empty key for a singleton parameter record. It rejects duplicate keys or missing fields and reports
  added, removed and changed records. Limit: 100 flat records per snapshot, 20 comparison fields and 200 characters per
  string. Results contain the supplied values and may be truncated.
- `xpp_validate_migration_data` checks up to 500 supplied records against explicitly supplied required fields, types,
  string lengths, allowed values and composite keys. It reports row numbers and errors, not row values. It cannot verify
  whether the rules are complete or reflect target business logic; unvalidated fields are listed.
- `xpp_validate_migration_csv` parses supplied CSV text using explicit column mappings and supplied rules. It does not
  read files or import data; verify the rules against the target. Input CSV may be sent to the configured AI provider.
- `xpp_inspect_task_recording` inspects supplied Task Recorder XML offline and reports menu, click and input
  hints, supplied Sequence ordering, form-context names and unsupported actions. Partial/missing sequence ordering and
  omitted output counts are explicit. Recorded values and descriptions are omitted; identifiers are unverified and can be
  sensitive. It does not open a browser, import RSAT cases or generate a test directly.
- `xpp_draft_playwright_test` turns explicitly supplied, observed actions and assertions into a **skipped** Playwright
  draft. It does not parse Task Recorder, write a file or run a browser. Review the script, authentication, target,
  side effects and cleanup; obtain specific non-production approval before unskipping or running it.
- `xpp_inspect_rsat_parameters` reads a user-approved absolute local `.xlsx` path (at most 16 MiB) and identifies
  documented RSAT workbook sections without returning cell values. Unlike the text-input tools above, it reads
  the supplied local file. It does not execute macros, validate all parameters or run RSAT.

For example, ask Claude to compare sanitized parameter exports from two named companies, using the parameter code as
the key. Independently confirm the snapshots and rules against the target before acting. Conversation inputs and tool
results may be sent to the configured AI provider: do not include credentials and minimize sensitive business data.

For Power BI handoff, `xpp_semantic_model_files` pages through all generated TMDL files and associated metadata from
local metadata. Repeat the generation inputs and revision for each page and assemble the chunks in order. The model
is a draft: verify relationships, data and security before importing or publishing it.

## Approved configuration and browser execution

Off by default. Enable `allowData`, host `FNO_STUDIO_ALLOW_FUNCTIONAL_CHANGES=true` and a matching
`FNO_STUDIO_ERP_URL` (cloud `.mcpb`: **Enable approval-gated functional actions** and **ERP MCP environment URL**).
Fresh ready OnlineDev status is required; sandbox, production and local AOS are refused.

- `xpp_plan_configuration_change` / `xpp_apply_configuration_change`: one keyed company-specific OData record,
  exact before/after values, usable ETag, conditional PATCH and selected-field read-back. No create/delete, key changes,
  wildcard ETags or automatic rollback.
- `xpp_plan_browser_test` / `xpp_run_browser_test`: observed company/menu/locators and explicit assertions in fresh
  installed Edge. Supply synthetic `FNO_TEST_*` values in the server environment before planning. The user signs in
  manually; poll `fno_operation_status`. No arbitrary JavaScript or saved profiles, screenshots or traces.

Planning returns the exact PowerShell approval command for **your own terminal**:
`node "<plugin>\cloud\cloud.js" approve <plan-id> [absolute-host-home]`. Claude must never run/simulate this or edit
approval files. You review the target, actual values, steps, side effects and cleanup. Plans expire after 30 minutes
and are single-use even after failure. Uncertain outcomes require inspecting application state; never blindly retry.
Plain JSON plans remain under the host's `approvals` folder; follow your data-retention policy.

The cloud `.mcpb` includes Playwright Core, not a browser. Git-plugin users receive an explicit user-terminal command
to install `playwright-core@1.58.2` under the host's `browser` folder if missing. Network routing is not a security
sandbox; clicks/fills can save immediately. Native RSAT execution and blind Task Recorder replay are not implemented.
Live browser validation checked origin/company/navigation without business changes; a separate intercepted synthetic
Edge scenario exercised fill/click/assertion. The only live change was the explicitly approved MCP client entry,
retained as approved. No business-record PATCH or completed Desktop installation is claimed.

## Data

The plugin's servers run on your computer. The metadata server is downloaded from the F&O Studio GitHub release
(SHA-256 checked). The environment tools call your environment's Dataverse and Microsoft's developer tools service
with your Azure CLI sign-in; the opt-in database credential request also looks up this machine's public IPv4 at
checkip.amazonaws.com. Tool results provided to Claude may be sent to the configured AI provider. Separate connectors,
including the Dynamics 365 ERP MCP server, have their own data-access and privacy settings.

For live forms and actions, add Microsoft's Dynamics 365 ERP MCP server separately; this plugin does not proxy those
operations or enforce its safety policy on that separate connection. Its own ERP record query sends one company context,
but cannot independently verify company or row count in the server's text response.