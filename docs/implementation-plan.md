# D365FO-for-Claude — Implementation plan

Repo: https://github.com/nazmolla/D365FO-for-Claude. Source product: [xpp-vscode](../upstream/xpp-vscode) (submodule,
pinned to **v0.23.2**). Approved. Based on design docs 01–07; decisions in [07](07-roadmap-risks.md#decisions). The plugin
and marketplace live in this separate repo (D5); the shared core lives in `xpp-vscode/core`, consumed through the
submodule (D1).

Status: Phase 0 **done**; Phases 2 (plugin MVP), 3 (sign-in) and 4 (`fno-cloud`) **done offline** (integrated
2026-12-14, pinned to F&O Studio **v0.23.2**; all offline checks pass, see "Integration checks"); **pending: the
supervised live test** ([checklist](03-cloud-layer.md#supervised-live-test-checklist)) and the manual Claude Code
session. **Desktop track** D1–D4 built (two `.mcpb` bundles); D5 (try in Claude Desktop) and D6 open. Phase 3 core
extraction done upstream.

**Functional increment verification:** 127 unit/integration tests pass, generated/type/documentation checks pass,
and both local Desktop bundles are built. Authorized live checks cover OnlineDev readiness, company-scoped OData,
an ETag-bound configuration preview with no approval/write, and browser origin/company/navigation assertions.
The packaged Playwright runtime also passed an actual synthetic Edge fill/click/assertion run with intercepted
requests. The plugin's own Azure CLI-backed ERP client now passes discovery, metadata and a one-row exact-key
company query after one explicitly approved client allow-list entry was added and retained. Initialization succeeds;
unsupported ping is reported explicitly, not counted as passed. No business-record PATCH or completed Desktop
installation is claimed.
Later legacy phases below are separate from this functional increment.

**Product direction** (updated 2026-12): the Claude product targets **functional consultants first** in Claude Desktop
and Claude Code. It should investigate live F&O processes, setup, records, errors, traces and security; support functional
testing, migration, analytics and reporting; and explain relevant technical behavior without requiring X++ authoring.
Metadata, live application data and trace evidence are distinct sources and must be identified as such.

The existing implementation is **metadata read-only by default**; `allowChanges` still enables developer tools from the
earlier parity design. A separately connected Dynamics 365 ERP MCP server is not controlled by that flag. Live
configuration changes and tests with side effects require explicit approval for each change and a confirmed
non-production environment. The existing skill instructions are guidance, not an enforcement mechanism for tools
provided by other connectors.

The functional-first increment includes guided investigation/testing skills, opt-in OData/ERP reads,
host-approved conditional configuration updates and actual declarative Edge execution, Task Recorder/RSAT inspection,
migration/CSV checks, setup comparison and complete paged Power BI TMDL handoff.
Implementation and end-to-end verification remain distinct; no blanket claim of live process coverage is made.
For local metadata today, connect an environment (`xpp_connect_environment`) or provide folders.
Opt-in scoped OData discovery and a bounded company read are live-verified on an authorized OnlineDev environment.
The earlier Azure CLI-backed ERP MCP 403 was resolved by adding its missing allowed-client entry through a separate,
explicitly approved administrator action. The plugin's own discovery, metadata and one-row exact-key company query
are now live-verified. The endpoint does not implement ping; status distinguishes successful initialization from
full ping support. Do not change allowed clients or permissions without separate specific approval. ERP form/actions
remain with the separately connected Microsoft server; the plugin intentionally does not provide generic forwarding.

Research inputs: Microsoft's [ERP MCP overview](https://learn.microsoft.com/en-us/dynamics365/fin-ops-core/dev-itpro/copilot/copilot-mcp)
and [RSAT overview](https://learn.microsoft.com/en-us/dynamics365/fin-ops-core/dev-itpro/perf-test/rsat/rsat-overview);
the community [D365 F&O regression tester](https://github.com/zamirgori/d365-fo-regression-tester) describes Task
Recorder XML replay with Playwright. These are references, not integrations or independently verified capabilities.
Microsoft's [configuration comparison runbook](https://github.com/microsoft/ai-agent-runbooks/tree/main/01-scenarios/D365-Finance-%26-SupplyChain-Compare-and-Copy-Configurations-Agent)
illustrates cross-company parameter checks and controlled updates; the community
[configuration comparator](https://github.com/prashantdce21MSFT/d365-fo-configuration-comparator) describes
form-based environment comparisons. Neither is included or automatically connected.

### Functional capability coverage and boundaries

| Workflow | Implemented support | Verification boundary |
|---|---|---|
| Explain a process, field, error or unexpected record | Investigation skill coordinates metadata, labels, code/reference search, company-scoped live reads and documentation. | Cite inspected evidence; installed metadata alone does not establish current behavior or record values. |
| Diagnose a slow or failed transaction | Existing trace parser/tool, source search and performance analysis, with session/time narrowing guidance. | Reuse the shipped parser; a trace does not prove a business cause or current setup. |
| Investigate and change configuration | Live reads, offline snapshot comparison, exact before/after plan, host approval, ETag PATCH and selected-field read-back. | OnlineDev only; one company-specific keyed record, simple scalar fields, usable ETag. No live write performed without specific approval. |
| Data migration and integrations | Entity discovery/metadata, rule-based row/CSV checks, dependency/load-order and reconciliation guidance. | Caller rules are not automatically target-verified; no automatic migration import or external-message replay. |
| Security and licensing | Metadata security/SoD analysis, role-design guidance and draft BI security. | Effective access and license recommendations require live assignments, data security and current licensing validation. |
| Analytics and reporting | Data dictionary, Fabric plans, complete revision-bound paged TMDL/files and metadata; local demo model reconstruction verified. | Import/publish and measure/RLS reconciliation require the user's Power BI/source access; no service publishing claimed. |
| Functional testing | Sequence-aware/context-resolved Task Recorder hints, RSAT section inspection, skipped test drafts and host-approved declarative Edge scenarios with assertions. | Unsupported/omitted recording actions explicit. No arbitrary scripts, native RSAT runner or blind recording replay. |
| Support and handoff | Investigation/testing skills combine source, trace and authorized live evidence into reproducible redacted business-impact summaries. | Identify observed/inferred/missing evidence; never invent successful remediation. |

Prioritize safe read-only investigation and connectivity before governed mutations and automated test execution. Every
integration needs a distinct trust boundary: instructions alone cannot enforce permissions on ERP MCP or browser tools.

Acceptance criteria for the functional surface:

- Offline snapshot comparison, migration checks and Playwright drafts must work without installing F&O metadata;
  identify supplied evidence and never claim that it represents the current environment.
- Live reads identify the target, signed-in identity, company and source, and return bounded results. Explicitly report
  missing access, unsupported entities, incomplete pages and environment prerequisites.
- Mutating and browser execution capabilities must enforce the approved target and action at their own boundary,
  require explicit approval for each change and a confirmed non-production target, and show outcome and side effects.
  A prompt, annotation or safety promise about a separately connected server is not enforcement.
- Imported recordings, generated scripts, BI models and migration rules are drafts until reviewed and verified;
  unsupported steps, missing assertions and unvalidated rules must be visible rather than silently omitted.

### Governed functional execution

- Host opt-in: `allowData` plus `FNO_STUDIO_ALLOW_FUNCTIONAL_CHANGES=true`, and `FNO_STUDIO_ERP_URL` matching the
  active configuration. Every plan/execution checks fresh ready OnlineDev status; other environment types are refused.
- Four tools: `xpp_plan_configuration_change`, `xpp_apply_configuration_change`, `xpp_plan_browser_test`,
  `xpp_run_browser_test`. No MCP boolean or conversation response approves a plan.
- Plans return the exact host PowerShell command. Only the human runs the interactive approval CLI, reviewing target,
  actual values, steps, effects and cleanup. Expiring 30-minute fingerprints and atomic single-use claims prevent
  changing/replaying an approved plan within this workflow. This is not a boundary against arbitrary host shell/file access.
- Configuration: exact current record/key/company and ETag, conditional PATCH, read-back; uncertain outcomes consume
  approval. No automatic retries, record create/delete or rollback. Downstream effects need independent verification.
- Browser: isolated installed Edge, manual user sign-in, observed accessible locators, host-supplied synthetic values,
  origin/company checks per step and after completion, explicit assertions, deadline/cancellation and cleanup.
  No persistent profiles, screenshots or traces. Network routing is not a security sandbox.
- Cloud `.mcpb` includes Playwright Core and its licenses, not a browser. Git-plugin users get an explicit terminal
  command for the pinned runtime when missing. Approval JSON remains under the local host's `approvals` folder;
  supplied before/after and synthetic values are not encrypted; apply the user's retention policy.
- Live evidence: authorized OnlineDev status; OData discovery plus a one-row company read; three read-only browser
  origin/company/navigation assertions; an actual ETag-bound configuration preview through the shipped tool, without
  granting approval or sending a write. The temporary preview was deleted after verification.
  Actual Edge fill/click/text assertion also passed using the packaged runtime against an intercepted
  synthetic page with no live network calls. The real public recording produced 20 actions, 11 explicit unsupported
  actions, complete Sequence ordering and 19 resolved form-context hints. The plugin's own ERP client passed
  discovery, metadata and one exact-key company query returning one row; the server additionally includes its
  system record identity. The only live change was the separately approved MCP client entry, retained as approved.
  No business-record PATCH or completed Claude Desktop installation is claimed.

## What F&O Studio v0.23.2 brings (upstream facts the plan builds on)

- **Server**: `XppVsCode.Server.exe`, stdio MCP, **47 tools**. Args: `--config <XPPConfig json> [--project <rnrproj>]
  [--rules <file>] [--workspace <folder>]... [--activity-log] [--tool-list full|search] [--read-only]`. Default `search`
  lists compact tools plus `xpp_get_tool_schema`; the plugin passes **`--tool-list full`** (Claude Code has its own tool
  search and deferral). `--read-only` (new in 0.23.2) leaves out and refuses the 10 change tools: 37 tools. Never
  `--allow-data` for the MCP server.
- **Instructions**: `initialize` carries a 6 KB **core prompt** ([XppCopilotSystemPrompt.txt](../upstream/xpp-vscode/server/Resources/XppCopilotSystemPrompt.txt))
  that lists the guide topics; the full guide is served by `xpp_get_guide(topic)`. Skills point to `xpp_get_guide`,
  they don't copy guide text.
- **Server zip**: every xpp-vscode release publishes `fno-studio-server-X.Y.Z.zip` + `.sha256` (server/bin, no
  Microsoft DLLs). Nothing to add to xpp-vscode's release.yml for that.
- **Agents**: **25 personas** in [agent-definitions.js](../upstream/xpp-vscode/scripts/agent-definitions.js).
- **Core** (`@fno-studio/core`): Dataverse, deploy, DB sync, SysTest, JIT SQL credentials, data client and insights,
  reconcile, environment discovery (registry `CurrentMetadataConfig`, XPPConfig), configurations, environment status,
  deployState (deployed vs built), UDE check and setup (0.23.2: `UdeSetupOptions.activateInVisualStudio`, default
  true; fno-cloud passes `makeVisualStudioActive`), local AOS.
- **VS Code-only tools: 7** — open element, deploy, run tests, environment status, request DB credentials, query data,
  reconcile data. Minus open element (UI only), these are the **fno-cloud** tools (Phase 4).

## Repo layout

```
D365FO-for-Claude/
├─ .claude-plugin/marketplace.json        marketplace "fno-studio" → plugins/fno-studio
├─ plugins/fno-studio/                    plugin root (what users install)
│  ├─ .claude-plugin/plugin.json          userConfig: folders, config, project, rules, allowChanges, allowData (all with defaults; .mcp.json references none: Desktop drops servers that do)
│  ├─ .mcp.json                           fno-studio (launcher → .NET server); fno-cloud (cloud/cloud.js)
│  ├─ launcher/launcher.js                bundled launcher + CLI `node launcher.js status|config|project` (committed; built from src/launcher)
│  ├─ agents/ skills/                     generated by scripts/gen-agents.js
│  ├─ server-manifest.json                server version + zip SHA-256 (binaries never in git)
│  ├─ cloud/cloud.js                      fno-cloud bundle (committed; built from src/cloud)
│  └─ hooks/ monitors/                    later phases
├─ desktop/                               Claude Desktop: manifest.json (fno-studio .mcpb), fno-cloud/manifest.json, skills, build.js
├─ src/launcher/                          TypeScript: discovery, download/verify/extract, spawn, CLI
├─ src/cloud/                             TypeScript: fno-cloud (sign-in, environments, deploy, tests, data)
├─ src/shared/                            what both share: folders-only mode, Desktop host
├─ upstream/xpp-vscode/                   git submodule pinned to a release tag (D1)
├─ scripts/                               build, gen-agents, e2e, security-probes wrapper, check-docs
├─ docs/                                  design docs 01–08, this plan
├─ test/                                  unit tests (node --test)
└─ .github/workflows/ci.yml
```

## Phase 0 — Repo bootstrap — DONE
Docs moved, README, LICENSE, toolchain (Node 20+, TypeScript, esbuild, `node --test`), submodule, CI skeleton.

## Phase 1 — Debugger spike (1 day) — doc 04 — open
- Node script starts DebuggerProxy with an `az` token, raw DAP client: initialize(clr) → attach(AXHost.exe) →
  setBreakpoints on a `testcust` method → configurationDone; trigger via SysTest.
- Record handshake behaviour, breakpoint binding. Output `docs/spike-results.md` → choose option A or B (D4).
- **Licence risk**: vsdbg's licence allows it only with Microsoft's tools (Visual Studio / VS Code family), which makes
  option A doubtful even if the handshake works. The spike must also settle the licence question; without a written
  "yes" option B is the default. No bypass/reverse-engineering of the vsdbg handshake.

## Phase 2 — Plugin MVP (1 week) — docs 02, 05 — DONE offline (manual session pending)
Built:
- `plugin.json` (userConfig `config`, `project`, `rules`, folders mode `packagesFolder`, `customFolder`, `xrefServer`,
  `xrefDatabase`, `allowChanges`, and for fno-cloud `allowData`), `.mcp.json` (server `fno-studio` = `node
  ${CLAUDE_PLUGIN_ROOT}/launcher/launcher.js serve`, server `fno-cloud` = `node ${CLAUDE_PLUGIN_ROOT}/cloud/cloud.js`,
  no options in `.mcp.json` since 2026-12-14: the servers read them, see doc 08 "Settings without user_config"), `marketplace.json`.
- Launcher (`src/launcher`, bundled with esbuild): configuration = plugin option `config` → folders mode (D2) → the
  plugin's active environment (fno-cloud's `configs\environments.json`) → `XPP_CONFIG` → registry
  `CurrentMetadataConfig` → local AOS (cloud-hosted/VHD) → clear error naming both ways to start and listing the
  configurations. Folders-only (folders, no `config`) is one rule in [src/shared/mode.ts](../src/shared/mode.ts), used by
  the launcher and fno-cloud (whose environment tools then answer NOT AVAILABLE). Project = plugin
  option → `XPP_PROJECT` → first `*.rnrproj` under `CLAUDE_PROJECT_DIR` (4 levels, skips hidden/bin/obj/node_modules);
  rules = plugin option → `.xpp/agent-rules.md`. Server = `XPP_SERVER_EXE` → cache
  `%LOCALAPPDATA%\fno-studio\server\<ver>` → download from the xpp-vscode release (HTTPS, no auth), SHA-256 against
  `server-manifest.json`, zip-slip-safe extraction, atomic rename; keeps one previous version. Spawns with
  `--config --project --rules --workspace --activity-log --tool-list full [--read-only]`, stdio inherited, logs on stderr only.
  Registry/XPPConfig reading reuses `core/src/environment/discovery.ts` from the submodule (bundled from source).
- Agent generator `scripts/gen-agents.js` (`--check` in CI): 25 `agents/<id>.md` (read-only personas get
  `disallowedTools` for Write/Edit/NotebookEdit/Bash/PowerShell and the server's write tools, so ERP MCP and other read
  tools stay usable), skill `fno-agents` (routing) and skill `xpp` (rules + guide topic index parsed from the core prompt).
- Status: fno-cloud tool `fno_status` (Claude Desktop has no terminal) and `node <plugin>/launcher/launcher.js status [--json] | config | project`. The `bin/` CLI was removed (2026-12-14): claude.ai and Claude Desktop refuse a plugin with a top-level `bin/`.
- Checks: unit tests, `claude plugin validate`, `scripts/e2e.js` (download, initialize, read-only: 37 tools and a refused
  change call, `--allow-changes`: 47; `--folders [--no-xref] [--desktop]`; 19 read-only calls), `scripts/security-probes.js`
  (upstream probes through the launcher, changes allowed).
Remaining for the exit:
- Manual session: `claude --plugin-dir ./plugins/fno-studio`, `/mcp` shows the server, agents load, confirm the
  `mcp__plugin_fno-studio_fno-studio__*` names and that MCP instructions reach the model.
- `claude plugin validate --strict` with a current Claude Code: passes with 2.1.346 (warning: no icon; the `bin/`
  warning is gone since `bin/` was removed).

## Desktop track (parallel to Phases 3–7) — doc 08
- **D1 Server read-only mode** — DONE upstream, released in xpp-vscode **v0.23.2** (pinned here):
  `--read-only` = `IChangePolicy` composed in `Program.Run`; tools with trait `Changes` (create/update/delete object,
  apply form pattern, create label, add/remove project items, build, package, set report design) are not listed and
  refused; bridge actions with a write kind or registered with `AddChange` (labels, project items, models, build,
  package, sync, checkpoint revert, import) are refused; the instructions get a READ-ONLY line. Best practice,
  conformance check (its fix mode is refused), select project, diff and export stay available.
- **D2 Launcher** — BUILT: folders mode (`packagesFolder` + optional `customFolder`, `xrefServer`/`xrefDatabase`; own
  configuration in `%LOCALAPPDATA%\fno-studio\configs`), order config → folders → plugin's active environment →
  `XPP_CONFIG` → registry → local AOS → error naming both ways; `allowChanges` (default false) → `--read-only`; a server
  ≤ 0.23.1 is refused in read-only mode; Claude Desktop host mode (`FNO_STUDIO_HOST`): no project search, workspace only from a project setting.
  Without a cross-reference database the server starts and where-used says it is unavailable (verified).
- **D3 Desktop packaging** — BUILT: an `.mcpb` holds exactly one server (manifest `server` is a single object), so the
  plugin's two servers ship as **two bundles**: `desktop/manifest.json` → `dist/fno-studio-<ver>.mcpb` (launcher) and
  `desktop/fno-cloud/manifest.json` → `dist/fno-cloud-<ver>.mcpb` (cloud.js; setting `allowData`
  as in plugin.json, plus `config`, `project`, `packagesFolder`); both .mcpb 0.3, node, win32; `npm run desktop`
  (official `mcpb` CLI validate + pack, unsigned) also writes `dist/skills/xpp.zip`; CI packs them. Both share
  `%LOCALAPPDATA%\fno-studio`, so an environment fno-cloud connects is what fno-studio starts with.
- **D4 Server pin** — DONE: `server-manifest.json` = 0.23.2 (first release with `--read-only`), e2e downloads and
  verifies it. Open: attach the two `.mcpb` and `xpp.zip` to this repo's releases (Phase 7).
- **D5 Try in Claude Desktop** — open: install both `.mcpb`, folders settings, read-only answers, Allow changes; how unset
  settings are substituted; tool list size (full vs compact); fno-cloud NOT AVAILABLE with folders only.
- **D6 Personas on Desktop** — Claude Desktop (unified experience): the plugin itself installs from this repository as a Git marketplace (agents,
  skills, both local MCP servers; no `bin/`); `.mcpb` users: MCP prompts from the server (25 personas), open; see doc 08.

## Phase 3 — Shared core + auth — DONE offline (live check pending)
- DONE upstream: `@fno-studio/core`, host interfaces `TokenProvider`, `Log`, `Progress`, `OperationOptions{signal}`, unit tests with recorded HTTP.
- Not extracted: debugger mapping in `src/debug.ts` → done in Phase 5 only if option A is chosen.
- Built here ([src/cloud/auth.ts](../src/cloud/auth.ts)): core bundled from source into fno-cloud. **Decided 2026-12-14:
  Azure CLI only.** `SignIn` = `az account get-access-token --resource <origin>` after `az account show`, tokens in memory
  until shortly before they expire; only those two az commands can run. No tool signs in: az missing or not signed in →
  NOT SIGNED IN with NEXT "run `az login` in your terminal". MSAL, the DPAPI token cache (PowerShell `ProtectedData`,
  flagged by company security tooling), `xpp_sign_in`/`xpp_sign_out` and the options `clientId`/`tenant` were removed.
- Deferred: a sign-in of the plugin's own (own or multi-tenant app registration), see [doc 03](03-cloud-layer.md#sign-in).
- Exit (live, pending): az sign-in against the test tenant (`fno_status`); `checkUdeConnection` from Node
  (`xpp_connect_environment checkOnly=true`).

## Phase 4 — fno-cloud MCP server — DONE offline (live check pending) — doc 03
- Tools: `fno_status`, `xpp_environments`, `xpp_select_environment`, `xpp_environment_status`,
  `xpp_connect_environment` (UDE setup; the plugin's own configuration in `%LOCALAPPDATA%\fno-studio\configs`; core's
  `runUdeSetup` with `activateInVisualStudio: makeVisualStudioActive`, so Visual Studio's active configuration is left
  alone unless asked), `xpp_deploy` (dbSync, syncOnly), `xpp_run_tests`, `fno_operation_status`
  (start + poll ≤ 60 s); with `allowData`: `xpp_request_database_credentials` (Reader; Writer only when explicitly asked;
  in memory only, requested again after a restart, never shown), `xpp_query_data`, `xpp_reconcile_data` through a private
  `XppVsCode.Server.exe --allow-data`.
- Stable error codes with NEXT hints; OnlineDev only for deploy/sync/tests/credentials; stale-deploy warning; bounded
  output; `operations.log` for monitors. The launcher follows the plugin's active environment before `XPP_CONFIG` and
  the registry (after `config` and folders); fno-cloud resolves with the same function. Folders-only: every environment
  tool (status, deploy, tests, data, select, connect) answers NOT AVAILABLE.
- Agents: "Not available yet" replaced by an "Environment tools" note; read-only agents also deny `xpp_deploy`,
  `xpp_run_tests`, `xpp_connect_environment`, `xpp_select_environment`.
- Tests: [test/cloud.test.js](../test/cloud.test.js), [test/cloud-security.test.js](../test/cloud-security.test.js)
  (fakes and recorded HTTP; CI).
- Exit (live, pending): on the test UDE: deploy `testcust`, module sync, one SysTest class, 5 rows of `CustGroup` with data
  on; [checklist](03-cloud-layer.md#supervised-live-test-checklist).

## Integration checks (2026-12-14, ws/desktop + ws/cloud merged, v0.23.2; superseded below) — offline, no sign-in, no environment calls
- `npm run check`: tsc, doc links, both bundles, 25 agents + 3 skills, both desktop manifests up to date.
- `npm test`: 41/41 (launcher, fno-cloud with fakes and recorded HTTP, fno-cloud security).
- `claude plugin validate`: plugin and marketplace pass (local 2.1.139); `--strict` with 2.1.346 (scratch
  `CLAUDE_CONFIG_DIR`): pass, one warning (no icon).
- `npm run desktop`: `mcpb validate` + `pack` pass for `fno-studio-0.1.0.mcpb` and `fno-cloud-0.1.0.mcpb`.
- `scripts/e2e.js` with an empty server cache (downloads and SHA-256-verifies the 0.23.2 zip), XvsDemo configuration:
  default read-only 26/26 (37 tools, change call refused); `--allow-changes` 24/24 (47 tools); `--folders` 25/25
  (folders from the XvsDemo configuration, own config under the cache's `configs`); `--folders --desktop` 25/25.
- `scripts/security-probes.js` through the launcher: 48/48.
- fno-cloud over stdio in folders-only mode: 9 tools; `xpp_environment_status`, `xpp_deploy`, `xpp_run_tests`,
  `xpp_select_environment` answer NOT AVAILABLE.

## Integration checks (2026-12-14, Cowork-installable plugin, Azure CLI-only sign-in)
Changes: no `bin/` (claude.ai and Cowork refuse it) → `fno_status` tool + `node launcher/launcher.js status`;
`displayName`; every option keeps a default (Cowork doesn't prompt); MSAL, `clientId`/`tenant`, `xpp_sign_in`/`xpp_sign_out`
and DPAPI/PowerShell removed; tokens and JIT database credentials in memory only.
- `npm run check`: pass. `npm test`: 40/40 (fakes only: fake Azure CLI, no PowerShell, no DPAPI; core's
  `deployPackages` replaced in the deploy test because it zips with PowerShell).
- fno-cloud security probes: 4/4, including a recording `az.cmd` first on `PATH`: every tool called (not signed in, then
  signed in) against a made-up environment; only `az account show` / `az account get-access-token` ran, no token printed.
- `claude plugin validate --strict` with 2.1.346 (scratch `CLAUDE_CONFIG_DIR`): plugin and marketplace pass, one warning
  (no icon). The local 2.1.139 rejects `displayName` (newer manifest key; Cowork reads it).
- `npm run desktop` (offline, cached mcpb 2.1.2): validate + pack pass for both bundles.
- `scripts/e2e.js` (XvsDemo, read-only default, fresh download of the 0.23.2 zip, SHA-256 checked): 25/25, 37 tools.
- `scripts/security-probes.js` through the launcher (XvsDemo): 48/48.
- One real check: `fno_status` over stdio with the real Azure CLI in folders-only mode (no environment): reports the
  account and tenant; only `az account show` ran, no token requested, no environment called.

## Integration checks (2026-12-14, Claude Desktop plugin without user_config)
Claude Desktop's log: "config references plugin user configuration ... user_config is not supported on the desktop host
bridge; dropping server" for fno-studio and fno-cloud. Changes: `.mcp.json` has no `env` and no `${user_config.*}` (a test
checks it); options resolved by [src/shared/options.ts](../src/shared/options.ts): `CLAUDE_PLUGIN_OPTION_<KEY>` (key
uppercased, `_` form accepted) > `FNO_STUDIO_*` (`.mcpb`) > Claude Code `pluginConfigs` (read only, with `CLAUDE_PLUGIN_ROOT`)
> `%LOCALAPPDATA%\fno-studio\settings.json` (`FNO_STUDIO_HOME` moves it) > defaults; fno-cloud tool `fno_configure` (path
options, checked; refuses `allowChanges`/`allowData`); `fno_status` shows each option's origin.
- `npm run check`: pass. `npm test`: 45/45 (option precedence, settings file, `.mcp.json` without user_config, fno_configure
  validation and refusal).
- `claude plugin validate --strict` 2.1.341 (scratch `CLAUDE_CONFIG_DIR`): plugin and marketplace pass (one directory
  warning: no icon).
- `npm run desktop`: mcpb validate + pack pass for both bundles (fno-cloud declares 9 tools).
- `scripts/e2e.js --settings` (XvsDemo configuration from a settings file in a scratch `FNO_STUDIO_HOME`): 25/25, 37 tools,
  config source `settings file "config"`; `--settings --desktop`: 25/25, project from the settings file.
- `scripts/security-probes.js` (XvsDemo, scratch `FNO_STUDIO_HOME`): 48/48.
- fno-cloud over stdio: `fno_configure` refuses `allowChanges`, saves config and project, `fno_status` shows their origin.

## Parity with F&O Studio for VS Code (2026-12-14, branch ws/parity) — doc 09
Goal: everything the extension does, except pure UI, without VS Code. Matrix: [09](09-parity.md) (182 commands: 76 available
before, 68 implemented here, 26 UI-only, 2 for the user elsewhere, 4 debugger/infolog blocked, 6 low-value gaps).
- **Studio tools** ([src/launcher/studio](../src/launcher/studio), 26 tools, 14 read-only): the launcher now pipes stdio
  through [src/launcher/proxy.ts](../src/launcher/proxy.ts), adds the studio tools to `tools/list` (change tools only with
  Allow changes) and answers them by calling the same server process (`xpp/bridge`, `xpp/lang`, `tools/call` with ids of its
  own), so metadata, `--read-only`, agent scope, ownership and checkpoints are the server's. Wizards reuse the extension's
  vscode-free builders (`upstream/xpp-vscode/src/scaffolding`), the form preview its renderer (`media/formPreview.*`, bundled
  as text by `scripts/build.js`).
- **fno-cloud**: `xpp_database_insights`, `xpp_explain_plan`, `xpp_forget_database_credentials` (allowData),
  `xpp_application_versions`.
- **Server change** (xpp-vscode `ws/parity`, not released): checkpoints (`checkpoint_entries`, `revert_checkpoint`) also in
  the agent's server (`--activity-log`). `xpp_checkpoint` show/revert need it; `server-manifest.json` stays at 0.23.2.
- **Debugger**: not allowed standalone (vsdbg licence), see [04](04-debugger.md#finding-2026-12-14-licence).
- Checks: `npm run check`; `npm test` 60/60; `claude plugin validate --strict` (2.1.341) plugin and marketplace pass;
  `scripts/e2e.js` read-only 39/39, `--folders --no-xref` 39/39, `--allow-changes` with the locally built server;
  `scripts/e2e-studio-writes.js` (locally built server, test lock) 21/21; `scripts/security-probes.js` 48/48.

## Phase 5 — Debugger tools (2–3 weeks) — doc 04
- Option per Phase 1. A: DAP client in fno-cloud + mapping logic moved to core. B: loopback MCP endpoint in the
  VS Code extension (127.0.0.1, random port, per-launch secret file with user-only ACL), fno-cloud forwards.
- Tools: debug_start / wait / stack / variables / evaluate (side-effect-free) / step / continue / breakpoints /
  infolog / stop.
- Safety: idle auto-continue+detach (120 s default), "frozen since" in every stopped result, OnlineDev only,
  orphaned proxy cleanup.
- Exit: live breakpoint in testcust + PurchTable `init`, triggered by SysTest, inspect, step, stop; kill test.

## Phase 6 — Hooks, skills, monitors (1 week) — doc 05
- PreToolUse: ask + prod check for deploy/sync/debug_start/query_data/delete_object; deny Write/Edit on
  PackagesLocalDirectory / metadata XML. PostToolUse validate after create/update. SessionStart health line
  (`node launcher/launcher.js status`), SessionEnd debug cleanup.
- Skills: build-deploy-test, debug, ude-setup, wizards (skills that call `xpp_create_object`, D6).
- Monitors: fno-operations, fno-debug (optional path only; tools work without them).

## Phase 7 — Release & docs (0.5–1 week) — doc 06
- xpp-vscode side: DONE (server zip + SHA-256 on every release).
- This repo release.yml: bump submodule, `node scripts/build.js`, `node scripts/gen-agents.js`, write
  `server-manifest.json` from the release's `.sha256`, validate, tag `vX.Y.Z`.
- Plugin README (requirements, install, userConfig, sign-in, data opt-in, debugger, ERP MCP companion).
- Exit: clean-machine install via `/plugin marketplace add nazmolla/D365FO-for-Claude`.

Total ≈ 5–7 weeks remaining. Phases 2 and 3 can run in parallel; 5 depends on 1, 3, 4.

## Hard rules carried over
Never redistribute Microsoft D365FO assemblies / DebuggerProxy / vsdbg; metadata read and changed only through the
metadata API; bounded tool output; changes need permission and never in production; never trigger or ask for
credentials (sign-in only in the browser).
