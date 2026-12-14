# 09 Parity with F&O Studio for VS Code

What F&O Studio for VS Code (xpp-vscode, v0.23.x) can do and how the Claude plugin does the same without VS Code. Written
2026-12-14 on branch `ws/parity`; every capability of the extension is listed once: the 182 `contributes.commands` of its
`package.json` (grouped), its 7 language model tools, the views and webviews, the (retired) `@fno` chat participant, the
wizards, tasks and status bar.

Status:

| Mark | Meaning |
|---|---|
| ✅ | Available in the plugin before this work (a server tool, an fno-cloud tool, an agent or a skill) |
| 🆕 | Implemented on `ws/parity` (tool name given) |
| 🖥 | Pure UI (an editor, tree, picker, panel layout); no conversational equivalent needed: the chat itself is the UI |
| 👤 | Possible, but must be run by the user outside this session (security tooling, licence or Microsoft download) |
| ⛔ | Blocked (licence) |
| ⏳ | Open gap, low value for a chat; the reason is given |

Where the tools live:

- **server**: the F&O Studio server's own MCP tools (`XppVsCode.Server.exe`, 47 tools; 37 read-only).
- **studio**: the plugin's own tools on the same `fno-studio` MCP server, new on this branch. The launcher
  ([src/launcher/proxy.ts](../src/launcher/proxy.ts)) adds them to `tools/list` and answers them by calling the same server
  process through its bridge (`xpp/bridge`, `xpp/lang`, `tools/call`), so they share its metadata, `--read-only` policy, agent
  scope, ownership rules and checkpoints. Metadata is read and changed only through the metadata API (bridge actions); no tool
  reads or writes AOT XML. Change tools are not listed and refused read-only, and preview first (`apply: true` after the user
  agrees). Source: [src/launcher/studio](../src/launcher/studio). 26 tools, 14 of them read-only.
- **cloud**: the `fno-cloud` MCP server ([src/cloud](../src/cloud)), built on `@fno-studio/core`.
- **agents/skills**: the 25 generated personas and the `xpp` / `fno-agents` skills.

## Summary

| | Commands (182) | LM tools (7) | Views and webviews (16) |
|---|---|---|---|
| ✅ available before | 76 | 6 | 5 |
| 🆕 implemented now | 68 | 0 | 7 |
| 🖥 UI-only | 26 | 1 | 3 |
| 👤 user runs elsewhere | 2 | 0 | 0 |
| ⛔ blocked | 4 | 0 | 1 |
| ⏳ open, low value | 6 | 0 | 0 |

A command is counted once, under the row that names it; a row marked both available and new counts as new. The `@fno`
chat participant (retired upstream) is covered by the agents. Counted with a script over the tables below.

New tools (studio unless marked): `xpp_scaffold`, `xpp_rename_element`, `xpp_duplicate_element`, `xpp_add_to_privilege`,
`xpp_element_tree`, `xpp_edit_element_node`, `xpp_relations`, `xpp_compare_elements`, `xpp_element_history`,
`xpp_model_dependencies`, `xpp_app_url`, `xpp_telemetry_queries`, `xpp_standard_code_drift`, `xpp_label_report`,
`xpp_edit_labels`, `xpp_manage_model`, `xpp_export_project`, `xpp_import_project`, `xpp_project_references`,
`xpp_sync_tables`, `xpp_pre_deploy_checklist`, `xpp_review_changes`, `xpp_checkpoint`, `xpp_preview_form`,
`xpp_generate_tests`, `xpp_run_snippet`; cloud: `xpp_database_insights`, `xpp_explain_plan`,
`xpp_forget_database_credentials`, `xpp_application_versions`.

**Server version**: everything works with the pinned server 0.23.2 except `xpp_checkpoint` show/revert, which needs the server
change on xpp-vscode `ws/parity` (checkpoints in the agent's server, `--activity-log`): with 0.23.2 they answer "Not available
in this process"; `start`/`end`/`list` work with 0.23.2. `server-manifest.json` stays at 0.23.2 until that server is released.

## Elements: find, open, edit (Application Explorer, element designer, code view)

| Capability (commands) | Status | Plugin path | Notes |
|---|---|---|---|
| Open Element, Locate in Application Explorer, Open Referenced Element, Go to Referenced Element, Go to Base Object (`openObject`, `revealInAot`, `openReference`, `goTo.referenced`, `goTo.BaseObject`) | ✅ | server `xpp_find_object`, `xpp_read_object` | Reading is the conversational "open" |
| Open Designer / View Code / Open to the Side (`openDesigner`, `viewCode`, `openDesignerToSide`, `designer.viewCode`, `designer.openMethod`) | ✅ 🆕 | `xpp_read_object`; 🆕 `xpp_element_tree` (tree, properties, method) | The designer's node tree and Properties window as text |
| Application Explorer views and filter (`aot.filter`, `aot.clearFilter`, `aot.modelView`, `aot.classicView`, `refreshAot`) | ✅ | `xpp_list_models`, `xpp_list_model_objects`, `xpp_list_objects` | Grouping by model/type is the tools' output |
| Copy Name, Copy X++ Reference (`copyName`, `copyReference`) | 🖥 | | The chat shows the name |
| New Element, New… (`newElement`, `designer.new`) | ✅ | `xpp_create_object` (78 types) | |
| Designer: New Method, Override Method (`designer.newMethod`, `designer.override`) | 🆕 | `xpp_element_tree` view `overrides`; `xpp_edit_element_node` `setMethod` | Overridable methods come with ready source |
| Designer: Delete, Rename, Duplicate, Move Up/Down node (`designer.delete`, `designer.rename`, `designer.duplicate`, `designer.moveUp`, `designer.moveDown`) | 🆕 | `xpp_edit_element_node` (`deleteNode`, `renameNode`, `duplicateNode`, `moveNode`) | |
| Designer: Add from Application Explorer, drag and drop (`designer.addElement`) | 🆕 | `xpp_edit_element_node` `addNode`; `xpp_update_object` | `xpp_element_tree` view `nodeTypes` lists what can be added |
| Designer property edits (Properties window) | 🆕 | `xpp_edit_element_node` `setProperty` | |
| Designer: Copy Event Handler Method (`designer.copyEventHandler`) | ✅ | agents write the handler from `xpp_read_object` / guide `events` | Clipboard step is UI |
| Designer: Find Event Handlers (`designer.findEventHandlers`) | 🆕 | `xpp_relations` view `extensions` | |
| Refresh Designer, Form Layout, Open Form Layout (`designer.refresh`, `designer.formLayout`, `openFormDesigner`) | ✅ 🆕 | `xpp_get_form_layout` (text); 🆕 `xpp_preview_form` (HTML + PNG) | |
| Create Extension, Create Code Extension (`createExtension`, `createCodeExtension`, `designer.createExtension`) | ✅ | `xpp_create_object` (extension types, CoC classes; ownership rules in the server) | |
| Delete, Exclude from Project, Add to Project (`deleteObject`, `excludeFromProject`, `addToProject`) | ✅ | `xpp_delete_object`, `xpp_remove_from_project`, `xpp_add_to_project` | |
| Rename… (`renameElement`) | 🆕 | `xpp_rename_element` | Element or table field; code method by method on the lines the cross references name; metadata via `replace_references` |
| Duplicate… (`duplicateObject`) | 🆕 | `xpp_duplicate_element` | |
| Add to Privilege… (`addToPrivilege`) | 🆕 | `xpp_add_to_privilege` | Standard default grants |
| Find References (`findReferences`, `showFeatureUsage`) | ✅ | `xpp_find_references` | Feature usage = where-used of the feature class |
| View Hierarchy, View References, View Dependencies (`viewHierarchy`, `viewReferences`, `viewDependencies`) | 🆕 | `xpp_relations` (`hierarchy`, `implementations`, `calls`, `dependencies`) | Call hierarchy in/out |
| View Entity Relationship Diagram (`viewErd`) | 🆕 | `xpp_relations` view `erd` (Mermaid) / `relations`, `incoming` | |
| Find Tag References (`tools.findTagReferences`) | 🆕 | `xpp_relations` `tags`, `tagged` | |
| Compare Code, Compare Metadata (`compare`, `compareMetadata`) | 🆕 | `xpp_compare_elements` | Unified diff, bounded |
| View History (`viewHistory`) | 🆕 | `xpp_element_history` | Git log and diffs of the element file |
| Show Changed Elements (`showChangedElements`) | ✅ | `xpp_diff_changes` | |
| Search Code in All Packages, Find Message Source, Find Similar Standard Implementations (`searchCode`, `findMessageSource`, `findExamples`) | ✅ | `xpp_search_code`, `xpp_find_message_source`, `xpp_find_examples` | |
| Code intelligence: Show Extensions and Handlers (`codeIntel.showExtensions`) | 🆕 | `xpp_relations` `extensions`, `extensionClass` | |
| Code intelligence: Configure, Toggle, Rebuild Extension Index (`codeIntel.configure`, `codeIntel.toggle`, `codeIntel.rebuildIndex`) | 🖥 | | Editor features (code lens, hovers); the server keeps its index current |
| Editor language features (hover, definition, completion, diagnostics, formatting, quick fixes, obsolete warnings) | ✅ | `xpp_read_object`, `xpp_find_references`, `xpp_build` diagnostics, `xpp_find_deprecations` | The model reads and writes code; no editor |
| Open Team Repository (`openTeamRepository`) | 👤 | | Creates directory junctions (`mklink /J`) into the custom metadata folder: endpoint security flags it; the user runs it in VS Code or by hand |

## Projects, models, labels, build and packages

| Capability (commands) | Status | Plugin path | Notes |
|---|---|---|---|
| Open / Open Recent / Close D365FO Project (`selectProject`, `openRecentProject`, `openProject`, `closeProject`) | ✅ | `xpp_select_project`; plugin option `project`, `fno_configure` | |
| Create D365FO Project (`createProject`) | ⏳ | | A `.rnrproj` (MSBuild XML, not metadata). Low value in a chat: `xpp_import_project` creates one from an export, and the user usually has one; add a template tool if asked |
| Open This Project, Open Project File, Refresh Project (`openThisProject`, `openProjectFile`, `refreshProject`) | 🖥 | `xpp_list_project_items` | |
| Create Model, Update Model Parameters (`tools.createModel`, `tools.updateModel`) | 🆕 | `xpp_manage_model` | |
| View Model Dependencies (`tools.modelDependencies`) | 🆕 | `xpp_model_dependencies` | |
| Export Project, Import Project .axpp (`tools.exportProject`, `tools.importProject`) | 🆕 | `xpp_export_project` (export, inspect), `xpp_import_project` | |
| Create Deployment Package (`tools.createPackage`) | ✅ | `xpp_package` | |
| Build Model, Build Project (`build`, `buildProject`, task `buildModel`/`buildProject`) | ✅ | `xpp_build` | |
| Add Reference, Remove Reference (`addReference`, `removeReference`) | 🆕 | `xpp_project_references` | |
| New C# Project, Build C# Project (`newCSharpProject`, `buildCSharpProject`) | ⏳ | | Claude Code builds C# itself (`dotnet`/MSBuild); `xpp_build` builds referenced C# projects first. A scaffolder adds little |
| Synchronize Table(s) with the Database (`syncTables`) | 🆕 | `xpp_sync_tables` (local AxDB); cloud `xpp_deploy` `syncOnly` (UDE) ✅ | |
| Find Labels (`tools.findLabels`) | ✅ | `xpp_read_label` | |
| Label editor (create/update labels) | ✅ | `xpp_create_label` | |
| Translate Missing Labels (`translateMissingLabels`) | 🆕 | `xpp_label_report` `missing` → the model translates → `xpp_create_label` | The chat model is the translator |
| Find Unused Labels (`findUnusedLabels`) | 🆕 | `xpp_label_report` `unused`; delete with `xpp_edit_labels` | Property uses read through the metadata API (`dump_element`), not by scanning XML |
| Export Labels, Import Labels (`exportLabels`, `importLabels`) | 🆕 | `xpp_label_report` `export` (CSV); `xpp_edit_labels` `import` | |
| Options (`tools.options`) | 🖥 | plugin options / `fno_configure` | |
| Restart X++ Server (`restartServer`) | 🖥 | | Claude restarts the MCP server (`/mcp`) |

## Wizards (src/scaffolding)

| Capability (commands) | Status | Plugin path | Notes |
|---|---|---|---|
| New Batch Job (SysOperation) (`newSysOperationJob`) | 🆕 | `xpp_scaffold` `batchJob` | The extension's own element builders (`src/scaffolding`, vscode-free) |
| New Report (`newReport`) | 🆕 | `xpp_scaffold` `report` | |
| New Approval Workflow (`newWorkflow`) | 🆕 | `xpp_scaffold` `workflow` | Also wires the table and the form |
| New Custom Service (`newService`) | 🆕 | `xpp_scaffold` `service` | |
| New Table with Form (`newTableWithForm`) | 🆕 | `xpp_scaffold` `tableWithForm` | |
| New Data Entity (`newDataEntity`) | 🆕 | `xpp_scaffold` `dataEntity` | Staging table by the server |
| New Business Event (`newBusinessEvent`) | 🆕 | `xpp_scaffold` `businessEvent` | Ownership: asks the user before extending another custom model |
| Add Number Sequence (`addNumberSequence`) | 🆕 | `xpp_scaffold` `numberSequence` | |
| New Feature (Feature Management) (`newFeature`) | 🆕 | `xpp_scaffold` `feature` | |
| New Form from Pattern, Apply Form Pattern (`newFormFromPattern`, `applyFormPattern`) | ✅ | `xpp_create_object` + `xpp_apply_form_pattern` | |
| Generate SysTest Class, with ATL test data (`generateTests`, `generateAtlTests`) | 🆕 | `xpp_generate_tests` | |
| Run Snippet in Environment (`runSnippet`) | 🆕 | `xpp_run_snippet` → `xpp_build` → cloud `xpp_deploy` → `xpp_app_url` | The user opens the SysClassRunner URL |

## Quality, review, upgrade, performance

| Capability (commands) | Status | Plugin path | Notes |
|---|---|---|---|
| Run Best Practice Checks (`bestPractice`) | ✅ | `xpp_check_best_practice` | |
| Check Model Conformance (`checkConformance`), model conformance view | ✅ | `xpp_check_conformance` (fix with changes) | |
| Review My Changes (`reviewChanges`) | 🆕 | `xpp_review_changes` | PR summary, security impact, best practice, performance, CoC without next |
| Pre-Deploy Checklist (`preDeployChecklist`) | 🆕 | `xpp_pre_deploy_checklist` | |
| Upgrade Readiness (`upgradeReadiness`) | ✅ | `xpp_find_deprecations` | |
| Standard Code Drift of Wrapped Methods (`standardCodeDrift`) | 🆕 | `xpp_standard_code_drift` (diffs); summary in `xpp_find_deprecations` | |
| Analyze Performance (`analyzePerformance`) | ✅ | `xpp_analyze_performance` | |
| Analyze Trace, trace panel (`analyzeTrace`) | ✅ | `xpp_analyze_trace` | Call tree as text |
| Telemetry Queries (Application Insights KQL) (`telemetryQueries`) | 🆕 | `xpp_telemetry_queries` | |
| Create Team Rules for Copilot (`createTeamRules`) | ✅ | `.xpp/agent-rules.md` (plugin option `rules`, passed as `--rules`) | Claude writes the file with the user |
| Show Usage Statistics (`showUsageStatistics`) | 🖥 | | Extension-local usage counters |
| Report a Problem (`reportProblem`) | 🖥 | | Opens a GitHub issue form |
| Verify Changes in the Running App (Copilot) (`verifyInRunningApp`) | ✅ | `xpp_app_url` + the user's browser MCP (Playwright) | |
| Results view: Run Again, Copy, Export, Clear (`results.rerun`, `results.copy`, `results.export`, `results.clear`) | 🖥 | | Tool output is the report |

## Security and BI

| Capability (commands) | Status | Plugin path | Notes |
|---|---|---|---|
| Security view: Analyze License, Who Can Access, Find Security Gaps, Segregation of Duties, Security Report (`security.analyzeLicense`, `security.whoCanAccess`, `security.findGaps`, `security.checkSod`, `security.report`) | ✅ | `xpp_analyze_security` (`license`, `access`, `gaps`, `sod`, `report`) | |
| Edit Segregation of Duties Rules (`security.editSodRules`) | ✅ | `xpp_analyze_security` `rulesJson` | |
| Security view Refresh, Filter, Clear Filter (`security.refresh`, `security.filter`, `security.clearFilter`) | 🖥 | | |
| Export Data Dictionary (`exportDataDictionary`) | ✅ | `xpp_generate_data_dictionary` | |
| Plan Fabric / Synapse Link (`planFabricLink`) | ✅ | `xpp_plan_fabric_link` | |
| Assess BYOD & Entity Store Migration (`assessBiMigration`) | ✅ | `xpp_assess_bi_migration` | |
| Generate Semantic Model (TMDL) (`generateSemanticModel`) | ✅ | `xpp_generate_semantic_model` | Claude Code writes the files |
| Draft BI Row-Level Security (`draftBiSecurity`) | ✅ | `xpp_draft_bi_security` | |
| Describe data model (data panel's shape) | ✅ | `xpp_describe_data_model` | |

## Reports

| Capability (commands) | Status | Plugin path | Notes |
|---|---|---|---|
| Open Report Designer (`reports.openDesigner`) | ✅ | `xpp_get_report_design`, `xpp_set_report_design` | |
| Create Precision Design, Add Data Region from Data Set (`reports.createPrecisionDesign`, `reports.addDataRegion`) | ✅ | `xpp_set_report_design` (`fromAutoDesign`, `dataSource`, `rdl`) | |
| Report preview | ✅ | `xpp_render_report` (PNG images), `xpp_compare_layout`, `xpp_measure_image` | |
| Install Report Preview Runtime (`reports.installRuntime`) | 👤 | | Microsoft's Report Viewer runtime from nuget.org after the user accepts Microsoft's licence; install it once with F&O Studio for VS Code, then `xpp_render_report` works from Claude |

## Environment, deploy, tests, data (fno-cloud)

| Capability (commands, LM tools) | Status | Plugin path | Notes |
|---|---|---|---|
| Connect to Environment (`connectEnvironment`) | ✅ | cloud `xpp_connect_environment` | |
| Check Prerequisites, Check Environment Connection (`checkPrerequisites`, `checkEnvironment`) | ✅ | cloud `xpp_connect_environment` `checkOnly` | |
| Select Environment, Select Configuration (`selectEnvironment`, `selectConfiguration`) | ✅ | cloud `xpp_select_environment`, `xpp_environments`, `fno_configure` | |
| New Configuration (`newConfiguration`) | ⏳ | | A second configuration of an environment for another code folder; `fno_configure` with folders covers the plugin's need |
| Show Active Configuration (`showEnvironment`) | ✅ | cloud `fno_status` | |
| Check Environment Application Version (`checkVersion`), environment status LM tool `xpp_environment_status` | ✅ | cloud `xpp_environment_status` | |
| Clean Up Old Application Versions (`cleanUpOldVersions`) | 🆕 | cloud `xpp_application_versions` | Deletes only confirmed, non-active versions |
| Switch Account (`switchAccount`), Sign In (pac) (`pac.signIn`) | ✅ | the user's `az login` (never run by Claude) | |
| Initialize Deployment Solution (pac) (`pac.init`) | 🖥 | | pac-only; F&O Studio deploys without pac |
| Deploy Models, Synchronize Database (`pac.deploy`, `pac.dbSync`, task `deploy`/`syncDatabase`), LM tool `xpp_deploy` | ✅ | cloud `xpp_deploy` (`dbSync`, `syncOnly`), `fno_operation_status` | |
| Run Tests, Test Explorer (`runTests`), LM tool `xpp_run_tests` | ✅ | cloud `xpp_run_tests` | |
| Request Database Credentials (`database.requestCredentials`), LM tool | ✅ | cloud `xpp_request_database_credentials` (allowData) | |
| Forget Database Credentials (`database.forgetCredentials`) | 🆕 | cloud `xpp_forget_database_credentials` | |
| Test Database Connection (`database.testConnection`) | ✅ | cloud `xpp_query_data` (`SELECT 1`) | |
| Browse Table Data, New SQL Query, data panel (`database.browseTable`, `database.newQuery`), LM tool `xpp_query_data` | ✅ | cloud `xpp_query_data` (table output) | |
| SQL panel Explain Plan | 🆕 | cloud `xpp_explain_plan` | |
| Database Performance Insights (`database.insights`) | 🆕 | cloud `xpp_database_insights` | |
| Run Reconciliation Suite (`database.reconcileSuite`), LM tool `xpp_reconcile_data` | ✅ | cloud `xpp_reconcile_data` | |
| Copy Database Connection Detail, Open in SSMS, Database menu (`database.copyConnection`, `database.openSsms`, `database.menu`) | 🖥 | | Credentials are never shown to the model |
| Open in Browser, Open Table Browser (`openInBrowser`, `openTableBrowser`) | 🆕 | `xpp_app_url` | URL for the user; nothing is opened |
| Try Data Entity (OData), Try Service Operation (`tryEntity`, `tryService`) | ⏳ | | Live HTTP calls to the F&O web API with the user's token: fits fno-cloud (az token for the F&O resource) but needs the supervised live test first; meanwhile the data and code tools explain the entity/service |
| Check Visual Studio's FinOps Tools Version (`checkVisualStudioTools`) | 🖥 | | Visual Studio specific |
| Environment menu (`environment.menu`), status bar, tasks | 🖥 | `fno_status` | |

## Debugger, infolog, agent session, DevOps

| Capability (commands) | Status | Plugin path | Notes |
|---|---|---|---|
| Launch Debugger (`debug.start`) | ⛔ | trace and test alternatives below | vsdbg licence: see [04 Debugger](04-debugger.md#finding-2026-12-14-licence) |
| Infolog: Clear, Filter, Copy (`infolog.clear`, `infolog.filter`, `infolog.copy`) | ⛔ | infolog lines of `xpp_run_tests` results | The infolog view shows debugger output events |
| Breakpoints, stepping, variables, evaluate (VS Code debug UI) | ⛔ | | Same licence finding |
| Copilot Activity view: View Changes, Clear (`activity.showChanges`, `activity.clear`) | 🆕 | `xpp_checkpoint` `show`; the agent's own transcript | |
| Start / End / Revert Copilot Checkpoint, Checkpoint menu (`agent.startCheckpoint`, `agent.endCheckpoint`, `agent.revertCheckpoint`, `agent.checkpointMenu`) | 🆕 | `xpp_checkpoint` (`start`, `end`, `list`, `show`, `revert` with `confirmedByUser`) | show/revert need the server after 0.23.2 |
| Set Copilot Scope (`agent.setScope`) | 🖥 | | A restriction the user sets on the agent; the server enforces it from `%LOCALAPPDATA%\XppVsCode\agentSession.json` for Claude too |
| Link Work Item, Open Work Item, Open Pipelines (`devops.linkWorkItem`, `devops.openWorkItem`, `devops.openPipelines`) | ✅ | the Azure DevOps / GitHub MCP servers or `gh`; `xpp_review_changes` lists work items named in commits | |
| `xpp_open_element` LM tool | 🖥 | | Opens an editor |

## Chat participant @fno (retired upstream) and personas

`@fno` was removed from F&O Studio (VS Code retires chat participants); its slash commands map to agents the plugin ships:
`/design` → `fno-studio:solution-designer`, `/extend` → `fno-studio:developer`, `/explain` → `fno-studio:archaeologist` or
`fno-studio:explainer`, `/review` → `fno-studio:reviewer`, `/support` → `fno-studio:support`, `/performance` →
`fno-studio:performance`. ✅ (25 agents, the `fno-agents` routing skill). Read-only agents also deny the studio change tools and
`xpp_checkpoint` (generated `disallowedTools`).

## Views and webviews

| View | Status | Plugin path |
|---|---|---|
| Application Explorer (tree) | ✅ | find/list/read tools |
| D365FO Project view, solution view | ✅ | `xpp_list_project_items`, `xpp_project_references` 🆕 |
| Security view | ✅ | `xpp_analyze_security` |
| Dynamics 365 view (tool menu) | 🖥 | the tools themselves |
| Results panel | 🖥 | tool output |
| Infolog panel | ⛔ | see debugger |
| Copilot Activity panel | 🆕 | `xpp_checkpoint` |
| Element designer webview | 🆕 | `xpp_element_tree`, `xpp_edit_element_node` |
| Form designer / form preview webview | 🆕 | `xpp_preview_form` (HTML with the extension's renderer, PNG via headless Edge), `xpp_get_form_layout` |
| Report designer and preview | ✅ | report tools, `xpp_render_report` images |
| Data panel, SQL panel | ✅ 🆕 | `xpp_query_data`; 🆕 `xpp_explain_plan`, `xpp_database_insights` |
| Trace panel | ✅ | `xpp_analyze_trace` |
| ERD and diagram panels | 🆕 | `xpp_relations` (Mermaid ERD, hierarchy) |
| Test Explorer | ✅ | `xpp_run_tests` |
| Label editor | ✅ 🆕 | `xpp_create_label`; 🆕 `xpp_label_report`, `xpp_edit_labels` |
| Status bar, tasks, walkthroughs | 🖥 | `fno_status` |

## For the user to run elsewhere (not run here)

- **Open Team Repository**: creates directory junctions (`mklink /J`) into the custom metadata folder; endpoint security flags
  junction creation. Run it in F&O Studio for VS Code or by hand.
- **Install Report Preview Runtime**: downloads Microsoft's Report Viewer runtime from nuget.org after accepting Microsoft's
  licence; run it once in F&O Studio for VS Code.
- **UDE setup steps that F&O Studio runs as administrator-like operations** (already in `xpp_connect_environment`, unchanged on
  this branch): XRef `RESTORE DATABASE`, `icacls` for `NETWORK SERVICE`, `RuntimeSymLinks` junctions, registry
  `CurrentMetadataConfig`, stopping `xppcAgent`, the public IPv4 lookup of `xpp_request_database_credentials`. Run them in the
  supervised live test only.
- **Debugger**: in F&O Studio for VS Code (licence).

## Tests on this branch

- Unit tests (`npm test`): the proxy (tools/list merge, read-only hiding and refusal, internal requests never reaching the
  client), every studio tool with a scripted bridge (wizard preview and rollback, rename only on referenced lines, privilege
  grants, URLs, checkpoint confirmation, diff, CSV, changes report, preview page escaping, test generator), the new fno-cloud
  tools with the fake server.
- `scripts/e2e.js` (read-only, folders, no-xref, changes allowed): the read-only studio tools against the XvsDemo
  configuration through the launcher.
- `scripts/e2e-studio-writes.js` (changes allowed, locally built server, under the test lock): checkpoint start → wizard →
  revert; add to privilege; designer edit; duplicate; rename; compare; generate tests; run snippet; build; cleanup and rebuild.
