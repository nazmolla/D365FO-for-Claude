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
 └─ fno-cloud   node cloud/cloud.js               (sign-in, environments, deploy, tests, data)
                 ├─ MSAL Node (browser sign-in) / Azure CLI fallback → Dataverse, DevTools service
                 └─ private XppVsCode.Server.exe --config … [--allow-data]  (test discovery; business data only when allowData)
```

## Modules

| File | What it does |
|---|---|
| [main.ts](../src/cloud/main.ts) | Composition (plugin options → services), MCP instructions, stdio |
| [mcp.ts](../src/cloud/mcp.ts) | Minimal MCP server: initialize, ping, tools/list, tools/call, input validation, progress notifications, cancellation, 12,000-character result cap, redaction |
| [auth.ts](../src/cloud/auth.ts) | `SignIn` (core `TokenProvider`): MSAL Node interactive browser flow + silent refresh, DPAPI cache plugin, Azure CLI fallback |
| [dpapi.ts](../src/cloud/dpapi.ts) | Windows DPAPI (CurrentUser) through PowerShell's `ProtectedData`, data on stdin/stdout only |
| [environments.ts](../src/cloud/environments.ts) | Active environment, the plugin's own environment list (`configs\environments.json`), listing, selection |
| [operations.ts](../src/cloud/operations.ts) | Long operations: start → id, wait ≤ 60 s, one environment-changing operation per environment, bounded log, `operations.log` for monitors |
| [serverProcess.ts](../src/cloud/serverProcess.ts) | The private F&O Studio server (JSON-RPC `xpp/bridge`, `xpp/data`), started on first use, stopped after 10 idle minutes |
| [credentials.ts](../src/cloud/credentials.ts) | JIT database credentials, one DPAPI-protected file per environment |
| [devops.ts](../src/cloud/devops.ts) | Project model/classes from the `.rnrproj`, model → package, package selection, built-vs-deployed state, SELECT guard |
| [tools.ts](../src/cloud/tools.ts) | The tool definitions and handlers |

## Tools

| Tool | What it does | Needs |
|---|---|---|
| `xpp_sign_in` | Browser sign-in (MSAL, PKCE, loopback); returns the account, never a token. Runs as an operation when the user takes longer than ~50 s | `clientId` option, else an existing Azure CLI sign-in |
| `xpp_sign_out` | Clears the plugin's token cache (Azure CLI's own sign-in is the user's) | — |
| `xpp_environments` | Active environment and why; environments the plugin connected; XPPConfig configurations (Visual Studio's active one marked); `online=true` lists the user's Dataverse environments (global discovery) | sign-in for `online` |
| `xpp_select_environment` | Makes an existing configuration the active one (plugin state, not the registry) | — |
| `xpp_environment_status` | READY/BUSY, state, type, versions, running and recent deploy/sync operations (text of core's `formatEnvironmentStatus`, as xpp-vscode's tool), fno-cloud's running operations, packages built after their last deploy | environment, sign-in |
| `xpp_connect_environment` | UDE setup through core's `runUdeSetup`: prerequisites check, downloads (PLD, XRef, FinOps tools), XRef restore, runtime links, configuration; `checkOnly` runs core's `checkUdeConnection` only | sign-in, OnlineDev |
| `xpp_deploy` | Deploy built packages (`dbSync` None/Module/Full) or `syncOnly` (always Full, see core) | environment, sign-in, OnlineDev, READY |
| `xpp_run_tests` | SysTest on the cloud runtime (core `runTests`); discovery through the private server; failures first; stale-deploy warning | environment, sign-in, OnlineDev, READY, project or `model` |
| `fno_operation_status` | Waits ≤ 60 s for an operation; RUNNING with progress, or the result; `cancel`; no id lists the session's operations | — |
| `xpp_request_database_credentials` | JIT SQL credentials (Reader; Writer only with `role: "Writer"` **and** `userRequestedWriter: true`) for this machine's public IPv4; kept DPAPI-protected, never shown | `allowData`, environment, sign-in, OnlineDev |
| `xpp_query_data` | One read-only SELECT (guard here + the server's SELECT-only, rolled-back execution), ≤ 500 rows, tab-separated | `allowData`, credentials (or a local AxDB) |
| `xpp_reconcile_data` | Core's `reconcileMeasures` (≤ 50 checks), every query SELECT-guarded | `allowData`, credentials |

Data tools are absent from `tools/list` **and** rejected as unknown tools by `tools/call` when `allowData` is off.

### Error codes

Every failure is an error result whose first line starts with a code and whose last line is `NEXT: …`:

| Code | When | NEXT |
|---|---|---|
| `NO ENVIRONMENT` | No configuration (plugin option, `XPP_CONFIG`, plugin state, registry, local AOS) | `xpp_environments`, then `xpp_select_environment` / `xpp_connect_environment` |
| `NOT SIGNED IN` | No silent token for the environment's Dataverse | `xpp_sign_in` (the user completes it in the browser) |
| `NO DATABASE ACCESS` | Data tool without valid credentials | `xpp_request_database_credentials` |
| `NOT AVAILABLE` | Folders-only mode and no environment | tell the user |
| `BUSY` | The environment (or an fno-cloud operation on it) is busy | `xpp_environment_status`, wait |
| `REFUSED` | Production/sandbox, Writer not explicitly asked, non-SELECT SQL, setup of a non-UDE | tell the user |
| `PREREQUISITES MISSING` | Setup prerequisites missing (admin installs are reported, never run) | the user installs them |
| `INVALID INPUT`, `FAILED` | Bad arguments; anything else (message redacted) | — |

## Sign-in

Rule: **the user signs in only in the browser**. Never device code, never username/password, never a secret in the
chat or a terminal, never `az login`, no token in any output or log.

1. **MSAL Node public client** (`@azure/msal-node`, bundled) with the plugin options `clientId` and `tenant` (default
   `organizations`). `xpp_sign_in` calls `acquireTokenInteractive` (authorization code + PKCE, loopback redirect
   `http://localhost`, `prompt=select_account`) and opens the system browser with `rundll32 url.dll,FileProtocolHandler`.
   Scope `<Dataverse org>/.default` (or Dataverse global discovery when no environment is known). One sign-in covers every
   Dataverse org and the DevTools service (same resource app); later tokens come from `acquireTokenSilent`.
2. **Token cache**: MSAL's serialized cache in `%LOCALAPPDATA%\fno-studio\auth\msal-cache.dat`, protected with DPAPI
   (CurrentUser, entropy `fno-studio/1`), reloaded when another fno-cloud process changed it. `@azure/msal-node-extensions`
   was **not** used: it depends on native modules (`keytar`, `@azure/msal-node-runtime`, its DPAPI `.node` addon) that a
   plugin installed from git without `npm install` cannot carry. The same Windows API (`CryptProtectData`) is called
   through PowerShell's `System.Security.Cryptography.ProtectedData`, with the data on stdin/stdout, never on a command line.
3. **Azure CLI fallback**, only when `az account show` succeeds silently: `az account get-access-token --resource
   <origin>` (the origin is validated as `https://host`). The plugin never signs in to or out of the Azure CLI.
4. **Tools never open a browser.** `SignIn.getToken` ignores `interactive: true` from core on purpose: core's
   `Dataverse.connect`, `checkUdeConnection` and `runUdeSetup` ask for interactive tokens, but only the user-triggered
   `xpp_sign_in` may start a browser sign-in. Everything else answers `NOT SIGNED IN`.

### Sign-in client ID: OPEN decision

MSAL needs a public client application ID. Options:

| Option | Assessment |
|---|---|
| **A. User's own app registration** (options `clientId`, `tenant`) — **implemented** | Compliant everywhere. Cost: each tenant registers a public client (redirect `http://localhost`, Dynamics CRM `user_impersonation`, maybe admin consent); steps in the [README](../README.md#sign-in). |
| **B. Publisher-registered multi-tenant public client** (decision D2) | Best experience for a Marketplace plugin: users need no registration, only tenant consent once. Needs the publisher to own and maintain the registration (verified publisher recommended), a privacy statement, and tenants that allow user consent or an admin who grants it. Not created: it is an account/legal decision for the user. The code supports it by putting the ID in the option default. |
| C. A Microsoft first-party public client ID (Azure CLI, Azure PowerShell, VS Code's, Power Platform CLI's) | **Not appropriate.** These IDs belong to Microsoft's own apps; Microsoft's guidance is that applications register their own (see "When you publish your own apps, you must use your own registration values" in [Use OAuth authentication with Dataverse](https://learn.microsoft.com/power-apps/developer/data-platform/authenticate-oauth)). Reusing one impersonates that app in sign-in logs and Conditional Access, and can stop working at any time. The Azure CLI fallback is different: there the CLI itself is the client. |
| D. Dataverse's sample app ID `51f81489-12ee-4a9e-aaae-a2591f45987d` | Documented for running Microsoft's samples during development only; same guidance as C. Not used. |
| pac (Power Platform CLI) | `pac auth create` signs in with pac's own first-party app, or with `--applicationId` for your own; neither makes its ID reusable. |

Recommendation: keep A (works today) and decide B before the Marketplace release. Until a client ID is set,
`xpp_sign_in` says how to set one up, and an Azure CLI sign-in the user made themselves works.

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
  stored per environment in `%LOCALAPPDATA%\fno-studio\credentials\<env>.dat` (DPAPI), sent only inside requests to the
  private server, dropped when the server reports a failed sign-in. Never returned to the model, never logged.
- Queries: fno-cloud's guard (one SELECT/WITH, no write/exec/INTO keywords outside strings and comments) then core's
  `readOnlyQuery` (never `allowWrite`, rolled back, ≤ 500 rows, 20,000 characters).
- Local (cloud-hosted/VHD) environments: AxDB with Windows authentication, no credentials.

## Tests

No test reaches an environment, Microsoft Entra or the Azure CLI.

- [test/cloud.test.js](../test/cloud.test.js): protocol (initialize, tools/list with and without `allowData`, hidden and
  unknown tools, bad input, progress, cancellation, the bundle over stdio); every tool's happy path with recorded HTTP
  ([test/fixtures/cloud](../test/fixtures/cloud) and core's fixtures) and the error codes; fake MSAL client (asserts no
  interactive sign-in from tools), fake Azure CLI runner, fake DPAPI and one real DPAPI round trip; private server stand-in
  ([fake-server.js](../test/fixtures/cloud/fake-server.js)) that records what it receives.
- [test/cloud-security.test.js](../test/cloud-security.test.js) (CI step "fno-cloud security probes"): data tools hidden
  and uncallable when off, non-SELECT refused, Writer refused without an explicit request, stdout is protocol only.
  cloud.test.js adds: production refused for deploy/sync/tests/credentials with no write request sent, no token or
  credential in any result, notification or stderr line, credentials protected at rest.

## Supervised live test checklist

Run with the user present (the sign-in is theirs, in the browser). Test environment only (copilot-instructions "Test
environment"): never `org2f1d2adc` or a configuration whose custom folder is a real project.

1. **Prepare**: an app registration as in the [README](../README.md#sign-in); `claude --plugin-dir ./plugins/fno-studio`;
   `/plugin` → fno-studio → set `clientId`, `tenant`; leave `allowData` off. `/mcp` shows `fno-cloud` with 9 tools.
2. **Sign-in**: ask "sign me in to F&O". Expect `xpp_sign_in`, a browser window, the user signs in there, result
   `SIGNED IN: <user>`. Restart Claude: `xpp_environment_status` works without a new sign-in (cache). Check
   `%LOCALAPPDATA%\fno-studio\auth\msal-cache.dat` is not readable text.
3. **Connect (check)**: `xpp_environments online=true`, then `xpp_connect_environment` with the test UDE's URL and
   `checkOnly=true` → `CHECK PASSED`. A production URL → `REFUSED`.
4. **Connect (full, optional, 30+ min, 16 GB)**: on a machine without the environment: `xpp_connect_environment` → poll
   `fno_operation_status` → `CONNECTED`. Check the registry `CurrentMetadataConfig` is unchanged and
   `%LOCALAPPDATA%\fno-studio\configs` holds the configuration; `/mcp` reconnect → `fno-studio status` shows the plugin's
   configuration.
5. **Deploy testcust**: `xpp_build` testcust (fno-studio), then "deploy testcust with a module sync" → `xpp_deploy
   models=["testcust"]` → poll → `DEPLOY SUCCEEDED`; `xpp_environment_status` shows the deploy and READY.
6. **One SysTest**: `xpp_run_tests classes=["XvsCoreLiveTest"] model="testcust"` → per-test results, no stale warning.
7. **Data**: turn `allowData` on, reconnect; `xpp_query_data` → `NO DATABASE ACCESS`; `xpp_request_database_credentials`
   (reason "Live test of F&O Studio for Claude", Reader) → `DATABASE ACCESS GRANTED`, no user/password shown; wait a few
   minutes; `SELECT TOP 5 CUSTGROUP, NAME FROM CUSTGROUP WHERE DATAAREAID = 'usmf'` → 5 rows. `UPDATE …` → `REFUSED`.
8. **Leak check**: search the session transcript, `%LOCALAPPDATA%\fno-studio\operations.log` and the MCP logs for
   `Bearer`, `eyJ`, the JIT user and password: none.
9. **Sign-out**: `xpp_sign_out`, then `xpp_environment_status` → `NOT SIGNED IN`.

## Risks and follow-ups

- Token lifetime over long jobs (core's `Dataverse` holds one token): give core a token callback per request.
- `runUdeSetup` option to choose the configuration folder (the registry part is done: `activateInVisualStudio`, 0.23.2).
- Publisher client ID (decision D2).
- `fno-studio login` CLI command: not built; `xpp_sign_in` covers it (the CLI's output would reach the model anyway).
- Debugger tools (Phase 5) reuse `SignIn` for DebuggerProxy's `--accessToken`.
