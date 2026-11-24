# 03 Cloud layer

Everything the extension does against the environment goes through a **Dataverse token from VS Code's Microsoft
sign-in** ([ude.ts](../upstream/xpp-vscode/src/ude.ts) `getDataverseToken` / `getDataverseTokenSilently`). That is the only
hard VS Code dependency of the cloud features; the rest is HTTP and process calls.

## Operations to port

| Tool (plugin) | Source | What it does |
|---|---|---|
| `xpp_deploy` | [udeDeploy.ts](../upstream/xpp-vscode/src/udeDeploy.ts) | Zip `<package>/...` + `fnomoduledefinition.json` → `<package>_1_0_0_1_managed.zip`, POST `msprov_fnopackages`, PATCH `msprov_packagepayload`, POST `msprov_deploypackagetofinopsasync`, poll `asyncoperations` |
| `xpp_db_sync` | udeDeploy.ts | `msprov_dbsynctofinopsasync` (None/Full/Module) |
| `xpp_run_tests` | [tests.ts](../upstream/xpp-vscode/src/tests.ts) `runTests` | `msprov_unittestexecutiononfinopsasync`, download .trx, summarize |
| `xpp_query_data` | [queryTool.ts](../upstream/xpp-vscode/src/database/queryTool.ts), [credentials.ts](../upstream/xpp-vscode/src/database/credentials.ts), server `DataQueryService.cs` | JIT SQL credentials (`msprov_getfinopssqljitaccessasync`), read-only query |
| `xpp_environment_status` | [deployState.ts](../upstream/xpp-vscode/src/deployState.ts), [dataverse.ts](../upstream/xpp-vscode/src/dataverse.ts) | Connected env, app/platform version, deployed vs built (stale warning used by tests) |
| `xpp_ude_setup` (skill-driven, long) | [ude.ts](../upstream/xpp-vscode/src/ude.ts), [setup.ts](../upstream/xpp-vscode/src/setup.ts), [xppConfig.ts](../upstream/xpp-vscode/src/xppConfig.ts) | Download PLD/XRef/VSIX, unzip, restore XRef, junctions, config, registry (steps in copilot-instructions "UDE setup") |

Not ported: `pac` wrappers that only open UI; `reportProblem.ts` (GitHub issue UI).

## Step 1: extract a VS Code–free core

Create `core/` (package `@fno-studio/core`) in `../upstream/xpp-vscode`, consumed by both the extension and the plugin:

- Move the HTTP/Dataverse/zip/poll logic of the files above into it. Replace `vscode` uses with injected interfaces:
  - `TokenProvider.getToken(resource, { interactive })`
  - `Progress.report(message)`, `CancellationSignal` (AbortSignal)
  - `Log.line(text)`
  - settings → plain options object
- The extension supplies VS Code implementations; the plugin supplies Node ones.
- Guard: a lint/check script fails when `core/` imports `vscode` (like `check-bridge-actions.js` guards the bridge).
- Golden master: deploy/test/data behaviour must not change for the extension; run the existing smoke suites
  (`node scripts/run-smoke.js`) and [data-test.js](../upstream/xpp-vscode/scripts/data-test.js) before/after.

## Step 2: auth without VS Code

VS Code's own client ID must not be reused outside VS Code. Token sources, in order:

1. **Own public client** (`userConfig.clientId`, same meaning as the extension's `xpp.auth.clientId`): MSAL Node,
   interactive browser sign-in on first use, then silent refresh; cache with `@azure/msal-node-extensions`
   (DPAPI-protected file under `%LOCALAPPDATA%\fno-studio`). Scope `<dataverse>/.default`.
2. **Azure CLI**: `az account get-access-token --resource <dataverse url>` when `az` is signed in.
3. **Publisher app registration** (later, decision D2): a multi-tenant public client registered by the publisher so
   users need no setup; requires tenant consent for Dataverse `user_impersonation`.

Rules: the plugin never asks for, prints or stores a secret in the conversation. Interactive sign-in opens the browser
from the MCP server process; the tool returns "sign-in required, complete it in the browser" and the model retries.
`bin/fno-studio login` does the same outside a session.

The same token is used for the debugger's `--accessToken` (04) and the DevTools client metadata service (UDE setup).

## Step 3: the `fno-cloud` MCP server

Node stdio MCP server (`@modelcontextprotocol/sdk`) in the plugin, exposing the tools above plus the debugger tools (04).

- **Long-running operations** (deploy 5–20 min, sync, tests, UDE setup 30+ min) must not block one tool call past
  Claude Code's MCP tool timeout. Pattern: `xpp_deploy` starts and returns an `operationId` at once;
  `xpp_operation_status(operationId, waitSeconds≤60)` polls. A monitor (05) prints progress lines so Claude is
  notified when the operation finishes.
- **Stale-deploy warning**: keep the extension's behaviour: `xpp_run_tests` says when the build is newer than the
  deployed package.
- **Bounded output**: test results summarized (failures first, max N), deploy logs tail only.

## Step 4: data access (security decision D3)

Today `--allow-data` is given only to the extension's own server processes, **never** to the MCP server
(copilot-instructions, "Business data"). In the plugin there is no "own process" that isn't model-driven, so:

- Default **off** (`userConfig.allowData = false`): `xpp_query_data` is not listed.
- When on: Reader JIT role only (`sqljitrole = Reader`), SELECT only (reuse `DataQueryService` validation), row cap,
  environment must be non-production (UDE check via `applicationdeploymenttype = OnlineDev`), and a `PreToolUse` hook
  asks the user every call (05).
- Writer role is never requested by the plugin.

## Verification

- Unit: core functions with a fake `TokenProvider` and recorded HTTP responses.
- Live (test UDE in copilot-instructions "Test environment"): deploy `testcust`, DB sync module, run one SysTest
  class, read 5 rows of `CustGroup` with data on.
- [security-probes.js](../upstream/xpp-vscode/scripts/security-probes.js) extended with: data tool hidden when off, non-SELECT
  refused, production environment refused.
