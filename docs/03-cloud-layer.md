# 03 Cloud layer: sign-in and the `fno-cloud` MCP server

Status: **built** (Phases 3 and 4 of the [implementation plan](implementation-plan.md)), tested with fakes and recorded
HTTP only. A supervised live session is still needed ([checklist](#supervised-live-test-checklist)).

Everything the plugin does against an environment runs in its second MCP server, `fno-cloud`
([src/cloud](../src/cloud), bundled into `plugins/fno-studio/cloud/cloud.js`). It is completely independent of VS Code: the
operations come from `@fno-studio/core` ([upstream/xpp-vscode/core](../upstream/xpp-vscode/core/src)), bundled from source
by esbuild like the launcher; this repo supplies the host side (sign-in, log, progress, cancellation, storage).

```
Claude Code / Claude Desktop
 ├─ fno-studio  node launcher/launcher.js serve  → XppVsCode.Server.exe --config … (metadata, 47 tools; never --allow-data)
 └─ fno-cloud   node cloud/cloud.js               (status, environments, deploy, tests, data)
                 ├─ the user's Azure CLI sign-in (az account get-access-token) → Dataverse, DevTools service
                 └─ private XppVsCode.Server.exe --config … [--allow-data]  (test discovery; business data only when allowData)
```

## Modules

| File | What it does |
|---|---|
| [main.ts](../src/cloud/main.ts) | Composition (plugin options → services), MCP instructions, stdio |
| [mcp.ts](../src/cloud/mcp.ts) | Minimal MCP server: initialize, ping, tools/list, tools/call, input validation, progress notifications, cancellation, 12,000-character result cap, redaction |
| [auth.ts](../src/cloud/auth.ts) | `SignIn` (core `TokenProvider`): tokens from the user's Azure CLI sign-in, kept in memory until shortly before they expire; only `az account show` / `az account get-access-token` may run |
| [environments.ts](../src/cloud/environments.ts) | Active environment, the plugin's own environment list (`configs\environments.json`), listing, selection |
| [operations.ts](../src/cloud/operations.ts) | Long operations: start → id, wait ≤ 60 s, one environment-changing operation per environment, bounded log, `operations.log` for monitors |
| [serverProcess.ts](../src/cloud/serverProcess.ts) | The private F&O Studio server (JSON-RPC `xpp/bridge`, `xpp/data`), started on first use, stopped after 10 idle minutes |
| [credentials.ts](../src/cloud/credentials.ts) | JIT database credentials, in memory per environment for the process lifetime (never on disk) |
| [devops.ts](../src/cloud/devops.ts) | Project model/classes from the `.rnrproj`, model → package, package selection, built-vs-deployed state, SELECT guard |
| [tools.ts](../src/cloud/tools.ts) | The tool definitions and handlers |

## Tools

| Tool | What it does | Needs |
|---|---|---|
| `fno_status` | Health check: Azure CLI account and tenant (never a token), whether a token is available for the environment, business data on/off, and what the launcher resolves (plugin version, mode, configuration, project, rules, server, the metadata server's last start, each option's value and origin). Never signs in; NEXT `az login` when not signed in | — |
| `fno_configure` | Saves the path settings (`config`, `project`, `rules`, `packagesFolder`, `customFolder`, `xrefServer`, `xrefDatabase`) in `%LOCALAPPDATA%\fno-studio\settings.json` after checking them (absolute paths of existing files and folders, known configuration names, SQL names); an empty value clears one. REFUSED for `allowChanges` and `allowData` (the user edits the file). The metadata server reads the file when it starts; see [08](08-claude-desktop.md#settings-without-user_config) | — |
| `xpp_environments` | Active environment and why; environments the plugin connected; XPPConfig configurations (Visual Studio's active one marked); `online=true` lists the user's Dataverse environments (global discovery) | sign-in for `online` |
| `xpp_select_environment` | Makes an existing configuration the active one (plugin state, not the registry) | — |
| `xpp_environment_status` | READY/BUSY, state, type, versions, running and recent deploy/sync operations (text of core's `formatEnvironmentStatus`, as xpp-vscode's tool), fno-cloud's running operations, packages built after their last deploy | environment, sign-in |
| `xpp_connect_environment` | UDE setup through core's `runUdeSetup`: prerequisites check, downloads (PLD, XRef, FinOps tools), XRef restore, runtime links, configuration; `checkOnly` runs core's `checkUdeConnection` only | sign-in, OnlineDev |
| `xpp_deploy` | Deploy built packages (`dbSync` None/Module/Full) or `syncOnly` (always Full, see core) | environment, sign-in, OnlineDev, READY |
| `xpp_run_tests` | SysTest on the cloud runtime (core `runTests`); discovery through the private server; failures first; stale-deploy warning | environment, sign-in, OnlineDev, READY, project or `model` |
| `fno_operation_status` | Waits ≤ 60 s for an operation; RUNNING with progress, or the result; `cancel`; no id lists the session's operations | — |
| `xpp_request_database_credentials` | JIT SQL credentials (Reader; Writer only with `role: "Writer"` **and** `userRequestedWriter: true`) for this machine's public IPv4; kept in memory only (requested again after a restart), never shown | `allowData`, environment, sign-in, OnlineDev |
| `xpp_query_data` | One read-only SELECT (guard here + the server's SELECT-only, rolled-back execution), ≤ 500 rows, tab-separated | `allowData`, credentials (or a local AxDB) |
| `xpp_reconcile_data` | Core's `reconcileMeasures` (≤ 50 checks), every query SELECT-guarded | `allowData`, credentials |

Data tools are absent from `tools/list` **and** rejected as unknown tools by `tools/call` when `allowData` is off.

### Error codes

Every failure is an error result whose first line starts with a code and whose last line is `NEXT: …`:

| Code | When | NEXT |
|---|---|---|
| `NO ENVIRONMENT` | No configuration (plugin option, `XPP_CONFIG`, plugin state, registry, local AOS) | `xpp_environments`, then `xpp_select_environment` / `xpp_connect_environment` |
| `NOT SIGNED IN` | Azure CLI missing, not signed in, or no token for the environment (other tenant, expired) | the user runs `az login` in their own terminal (never the model, never in the chat) |
| `NO DATABASE ACCESS` | Data tool without valid credentials | `xpp_request_database_credentials` |
| `NOT AVAILABLE` | Folders-only mode and no environment | tell the user |
| `BUSY` | The environment (or an fno-cloud operation on it) is busy | `xpp_environment_status`, wait |
| `REFUSED` | Production/sandbox, Writer not explicitly asked, non-SELECT SQL, setup of a non-UDE | tell the user |
| `PREREQUISITES MISSING` | Setup prerequisites missing (admin installs are reported, never run) | the user installs them |
| `INVALID INPUT`, `FAILED` | Bad arguments; anything else (message redacted) | — |

## Sign-in

Decision (2026-12-14): **Azure CLI only**. The user signs in with `az login` in their own terminal (in their browser);
fno-cloud only reads tokens from that sign-in.

1. `SignIn.getToken(resource)` = `az account get-access-token --resource <origin> --output json` (the origin is
   validated as `https://host`; account and tenant are those of the user's az sign-in), after `az account show`
   succeeded. The token is kept **in memory** until 5 minutes before `expires_on`: no token cache on disk, so nothing
   to protect (no DPAPI, no PowerShell).
2. Only two az commands can run: `account show` and `account get-access-token` (`isAllowedAzCommand`, checked before a
   process starts). Never `az login`, `az logout` or `account set`.
3. **No tool signs in.** az missing → `NOT SIGNED IN`, NEXT "install the Azure CLI, then `az login`"; not signed in →
   NEXT "open a terminal and run `az login` (sign in in your browser), then try again"; signed in but no token for the
   environment → NEXT `az login --tenant <tenant>`. The model is told never to run `az login` itself and never to ask
   for credentials in the chat. `interactive: true` from core is ignored.
4. `fno_status` reports the account (never a token). Removed with this decision: `xpp_sign_in` / `xpp_sign_out` (MSAL
   browser sign-in), the DPAPI token cache, the options `clientId` and `tenant`, and `@azure/msal-node`.

### Deferred: a sign-in of the plugin's own

An own or publisher multi-tenant **app registration** (browser sign-in without the Azure CLI) is a later decision. Notes
for then: Microsoft's first-party client IDs (Azure CLI, VS Code, pac) are not to be reused; applications register their
own ([Use OAuth authentication with Dataverse](https://learn.microsoft.com/power-apps/developer/data-platform/authenticate-oauth)).
A token cache on disk would need protection that doesn't run PowerShell crypto (company security tooling flags it).

## Environments and configurations

What core's `runUdeSetup` writes (read, not changed — xpp-vscode is read-only from here):

- `%LOCALAPPDATA%\Microsoft\Dynamics365\<appVersion>\PackagesLocalDirectory` (and FinOpsTools), the restored XRef
  database, `RuntimeSymLinks\<org>` junctions, a custom metadata folder (`C:\CustomXppMetadata<random>` unless one exists);
- `XPPConfig\<org>___<appVersion>.json` (Visual Studio's folder; needed so the metadata and XRef are shared, not duplicated);
- the registry `CurrentMetadataConfig` / `FrameworkDirectory` **when Visual Studio has no configuration of that org**.

What fno-cloud adds around it:

- `runUdeSetup` gets `activateInVisualStudio: makeVisualStudioActive` (core option since F&O Studio 0.23.2, default true
  in VS Code): by default the setup leaves Visual Studio's active configuration alone; with `makeVisualStudioActive=true`
  it makes the new configuration Visual Studio's active one unless Visual Studio already has one of this environment's.
- A copy of the configuration in `%LOCALAPPDATA%\fno-studio\configs\<org>___<appVersion>.json`, recorded in
  `configs\environments.json` (org, Dataverse URL, both files) as the **active environment of the plugin**.
- The launcher (`fno-studio` metadata server) resolves the configuration as: plugin option `config` → folders
  (`packagesFolder`) → **plugin's active environment** → `XPP_CONFIG` → registry → local AOS. fno-cloud uses the same
  order (the launcher's `resolveConfig`), except that folders mean `NOT AVAILABLE`.
- Prerequisites are checked with core's `checkPrerequisites`; what needs administrator rights (LocalDB, .NET 4.8) is
  reported with the installer's page, never run. 16 GB free disk is required only when the org has no configuration yet.
- Folders-only mode, one rule for both servers ([src/shared/mode.ts](../src/shared/mode.ts) `isFoldersOnly`): the option
  `packagesFolder` (env `FNO_STUDIO_PACKAGES`) is set and `config` (`FNO_STUDIO_CONFIG`) is not. The launcher then
  starts the server from the folders, and every fno-cloud environment tool (status, deploy, tests, data, select, connect)
  answers `NOT AVAILABLE`, even when the plugin has an active environment: the folders win, as in the launcher.

## Deploy, sync, tests

- Core's `deployPackages` / `syncDatabase` / `runTests`, polling every 15 s (tests 5 s). Before each, fno-cloud reads the
  environment status: not OnlineDev → `REFUSED` (nothing sent), not ready → `BUSY`.
- Packages: requested models (model → package by `Descriptor\<model>.xml`), else the project's model (`<Model>` in the
  `.rnrproj`), else the only built package.
- Built vs deployed: built = time of `<package>\bin\Dynamics.AX.<package>.dll`, deployed = last fno-cloud deploy
  (`deploy-state.json`); `xpp_run_tests` and `xpp_environment_status` warn when the build is newer.
- Differences from xpp-vscode's deploy: no Pdb2Pdb conversion (portable PDBs matter only for the debugger, Phase 5) and no
  C# project build (the server's `xpp_build` handles C# references). One Dataverse token is used for the whole job
  (as in xpp-vscode); a job longer than the token lifetime (60–90 min) can fail its polling — see the risks.

## Business data

- Only when `allowData` is on. The private server is started with `--allow-data`; the model never talks to it (it is not
  an MCP server of the session) and the `fno-studio` MCP server never gets the flag.
- Credentials: core's `requestSqlCredentials` for this machine's public IPv4 (`checkip.amazonaws.com`, as Visual Studio),
  kept **in fno-cloud's memory only**, per environment, never on disk: after the MCP server restarts they must be
  requested again. Sent only inside requests to the private server, dropped when it reports a failed sign-in or they
  expire. Never returned to the model, never logged.
- Queries: fno-cloud's guard (one SELECT/WITH, no write/exec/INTO keywords outside strings and comments) then core's
  `readOnlyQuery` (never `allowWrite`, rolled back, ≤ 500 rows, 20,000 characters).
- Local (cloud-hosted/VHD) environments: AxDB with Windows authentication, no credentials.

## Tests

No test reaches an environment, Microsoft Entra or the real Azure CLI, and none starts PowerShell.

- [test/cloud.test.js](../test/cloud.test.js): protocol (initialize, tools/list with and without `allowData`, hidden and
  unknown tools, bad input, progress, cancellation, the bundle over stdio); every tool's happy path with recorded HTTP
  ([test/fixtures/cloud](../test/fixtures/cloud) and core's fixtures) and the error codes; a fake Azure CLI runner (records
  every az command; token caching and expiry; refused commands); `fno_status`; core's `deployPackages` replaced (it
  zips with PowerShell); private server stand-in ([fake-server.js](../test/fixtures/cloud/fake-server.js)) that records
  what it receives; a source and bundle scan (no MSAL, DPAPI, PowerShell, `login`/`logout` arguments).
- [test/cloud-security.test.js](../test/cloud-security.test.js) (CI step "fno-cloud security probes"): data tools hidden
  and uncallable when off, non-SELECT refused, Writer refused without an explicit request, stdout is protocol only, and
  **no tool path runs `az login`**: a recording `az.cmd` first on `PATH`, every tool called (not signed in, then signed
  in) against a made-up environment; only `account show` / `account get-access-token` ran and no token was printed.
  cloud.test.js adds: production refused for deploy/sync/tests/credentials with no write request sent, no token or
  credential in any result, notification or stderr line, credentials in memory only.

## Supervised live test checklist

Run with the user present (the sign-in is theirs: `az login` in their terminal). Test environment only
(copilot-instructions "Test environment"): never `org2f1d2adc` or a configuration whose custom folder is a real project.

1. **Prepare**: the user ran `az login` (tenant of the test UDE); `claude --plugin-dir ./plugins/fno-studio`; leave
   `allowData` off. `/mcp` shows `fno-cloud` with 10 tools.
2. **Status**: ask "F&O Studio status". Expect `fno_status` with the az account and "token available" for the test UDE.
   With az signed out (the user runs `az logout` themselves): `NOT SIGNED IN` with NEXT `az login`, and no browser opens.
3. **Connect (check)**: `xpp_environments online=true`, then `xpp_connect_environment` with the test UDE's URL and
   `checkOnly=true` → `CHECK PASSED`. A production URL → `REFUSED`.
4. **Connect (full, optional, 30+ min, 16 GB)**: on a machine without the environment: `xpp_connect_environment` → poll
   `fno_operation_status` → `CONNECTED`. Check the registry `CurrentMetadataConfig` is unchanged and
   `%LOCALAPPDATA%\fno-studio\configs` holds the configuration; `/mcp` reconnect → `fno_status` shows the plugin's
   configuration.
5. **Deploy testcust**: `xpp_build` testcust (fno-studio), then "deploy testcust with a module sync" → `xpp_deploy
   models=["testcust"]` → poll → `DEPLOY SUCCEEDED`; `xpp_environment_status` shows the deploy and READY.
6. **One SysTest**: `xpp_run_tests classes=["XvsCoreLiveTest"] model="testcust"` → per-test results, no stale warning.
7. **Data**: turn `allowData` on, reconnect; `xpp_query_data` → `NO DATABASE ACCESS`; `xpp_request_database_credentials`
   (reason "Live test of F&O Studio for Claude", Reader) → `DATABASE ACCESS GRANTED`, no user/password shown; wait a few
   minutes; `SELECT TOP 5 CUSTGROUP, NAME FROM CUSTGROUP WHERE DATAAREAID = 'usmf'` → 5 rows. `UPDATE …` → `REFUSED`.
   Reconnect (`/mcp`): `xpp_query_data` → `NO DATABASE ACCESS` again (credentials were in memory only); nothing under
   `%LOCALAPPDATA%\fno-studio\credentials`.
8. **Leak check**: search the session transcript, `%LOCALAPPDATA%\fno-studio\operations.log` and the MCP logs for
   `Bearer`, `eyJ`, the JIT user and password: none.

## Risks and follow-ups

- Token lifetime over long jobs (core's `Dataverse` holds one token): give core a token callback per request.
- `runUdeSetup` option to choose the configuration folder (the registry part is done: `activateInVisualStudio`, 0.23.2).
- A sign-in of the plugin's own (own or multi-tenant app registration): deferred, see [Sign-in](#sign-in).
- Core zips deploy packages and unpacks test results with PowerShell (`Compress-Archive`-style .NET zip, `Expand-Archive`;
  no crypto). If endpoint tooling objects to those too, core needs a Node zip.
- Debugger tools (Phase 5) reuse `SignIn` for DebuggerProxy's `--accessToken`.
