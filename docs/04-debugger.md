# 04 Debugger (AI-driven)

Goal: Claude debugs X++ on its own: sets breakpoints, triggers the code, inspects the stopped state, steps, and
reports evidence, with no person driving a debugger UI.

## How the extension debugs today

From [debug.ts](../upstream/xpp-vscode/src/debug.ts):

- **UDE (main target)**: `Microsoft.Dynamics.AX.DebuggerProxy.exe` from the FinOps VSIX (`findDebuggerProxy`) runs
  as the DAP adapter: `--port <free port> --remoteProxyHost <F&O host> --VSVersion vsdbg --accessToken <Dataverse token>`.
  It tunnels over `wss://<env>/___sidecar/AOS1/remote-debugger/connect` to **vsdbg next to AXHost.exe in the cloud**.
  `ProxyDebugAdapter` (inline adapter) sits between VS Code and the proxy and:
  - sends `initialize` with `adapterID: 'clr'` (vsdbg rejects `xpp`);
  - maps breakpoints: code view (`xpp:`) → debug source copy in `%TEMP%\XppDebugSource` (bridge action
    `complete_source`) → PDB document name `xppSource://Source/<model folder>\<AxType>_<Name>.xpp`, and back;
  - attach config: `processName: AXHost.exe`, `requireExactSource: false`, `sourceFileMap`, `moduleFilter`
    `loadOnlyIncluded` (own modules, referenced assemblies, only the `.netmodule` holding a standard breakpoint);
    Just My Code / symbols-on-demand / exception logging left at VS defaults (review finding E20: changing them hung
    the UDE);
  - parses Infolog from output events (`<InfologMessage>`);
  - tracks `stoppedThread`: **while stopped, AXHost is frozen for every user of the environment**.
- **Local AOS (CHE/VHD)**: attaches the C# extension's vsdbg (`clr`) to w3wp/iisexpress/Batch, after converting PDBs
  with Pdb2Pdb (`attachLocal`).
- **The handshake**: per copilot-instructions, *VS Code core answers vsdbg's `handshake`*. `ProxyDebugAdapter` just
  passes the reverse request through. Answering it requires VS Code's proprietary signing module (`vsda`).

## The blocker

1. **Technical**: a standalone DAP client (Node or .NET) probably cannot answer vsdbg's `handshake`, so the session
   would not start. Unverified for the DebuggerProxy path: the spike below decides it.
2. **Licence**: vsdbg's licence limits use to Visual Studio / VS Code family products. A Claude-driven client
   outside VS Code is outside that licence, even if (1) can be worked around. Get a clear answer before shipping
   (decision D4); do not reverse-engineer or bypass the handshake. This makes option A doubtful: the spike must
   decide both the technical and the licence question, and option B stays the default without a written "yes".
3. **Local AOS**: no open-source DAP engine for .NET Framework (netcoredbg is .NET Core only). A custom ICorDebug
   engine is possible but large, for an environment type being retired. Not planned.

## Finding 2026-12-14: licence

Researched without running DebuggerProxy or vsdbg (the spike above stays open, and is not needed for the decision):

- vsdbg is the debugger of Microsoft's C# extension. Its licence (dotnet/vscode-csharp
  [RuntimeLicenses/license.txt](https://github.com/dotnet/vscode-csharp/blob/main/RuntimeLicenses/license.txt)) says
  "You may only use the C# Extension for Visual Studio Code with Visual Studio Code, Visual Studio or Xamarin Studio
  software", and under scope "You may not work around any technical limitations in the software" and may not "reverse
  engineer, decompile or disassemble the software". Microsoft's wiki
  ([.NET Core Debugger licensing](https://github.com/dotnet/vscode-csharp/wiki/Microsoft-.NET-Core-Debugger-licensing-and-Microsoft-Visual-Studio-Code))
  adds that it works only with Microsoft-distributed Visual Studio Code, not even with OSS builds of VS Code.
- The `handshake` reverse request is exactly such a technical limitation. Answering it outside VS Code (with or without
  VS Code's `vsda` module) is working around it.
- The vsdbg and DebuggerProxy that F&O debugging uses come in Microsoft's FinOps Visual Studio extension, which is licensed
  for use with Visual Studio; F&O Studio for VS Code relies on the same pieces inside VS Code. Neither may be redistributed
  (hard rule).

**Decision**: option A (a standalone, Claude-driven debugger) is **not allowed** and is not built. The licence-clean way is
option B, which needs VS Code with F&O Studio running as the debug host: it contradicts the goal of a plugin independent of
VS Code, so it stays a later, optional bridge for users who have VS Code anyway. Until then the plugin's answers to "what does
this code do at run time" are:

- **Traces**: the user takes a trace in the web client (Settings > Trace); `xpp_analyze_trace` gives the call tree, the
  slow calls and the SQL, the run-time view a breakpoint session would give, for the whole request.
- **Tests as probes**: `xpp_generate_tests` + `xpp_run_tests` (fno-cloud) run the code path with chosen inputs on the
  environment; assertion messages and, for failed tests, the infolog come back in the result.
- **Snippets**: `xpp_run_snippet` runs X++ once through SysClassRunner (info() output in the web client).
- **Data**: `xpp_query_data` shows the records the code works on; `xpp_find_message_source` finds the code behind an error.

## Spike (do first, about 1 day)

On the test UDE (copilot-instructions "Test environment"):

1. Node script: start DebuggerProxy with the arguments above and a token from `az account get-access-token`.
2. Connect a raw DAP client to the port: `initialize` (`adapterID: clr`), `attach` (`processName: AXHost.exe`,
   the module filter for `testcust`), `setBreakpoints` on one `testcust` class method, `configurationDone`.
3. Record every message. Questions:
   - Does a `handshake` reverse request arrive? Does the session fail without an answer?
   - Does the breakpoint bind (`verified: true`) and stop when the method is run (trigger via SysTest)?
4. Output: `spike-results.md` in this folder with the message log (tokens redacted) and the decision for option A or B.

## Option A: standalone (if the spike passes AND the licence allows it)

Debug tools in the `fno-cloud` MCP server (03), with the mapping logic moved from `debug.ts` into the shared core
(01, decision 2): debug-source writing, document maps, `complete_source`, module filter, Infolog parsing.

## Option B: VS Code as a background debug host (works today, licence-clean)

F&O Studio in VS Code keeps owning the debug session (real VS Code, real vsdbg handshake). The extension exposes the
debug tools below on a **local loopback MCP endpoint** (or extends its existing MCP server registration) using
`vscode.debug.startDebugging`, `vscode.debug.addBreakpoints`, `session.customRequest('stackTrace' | 'scopes' |
'variables' | 'evaluate' | 'next' | 'stepIn' | 'stepOut' | 'continue')`, `onDidReceiveDebugSessionCustomEvent` /
tracker for `stopped`. The plugin's `fno-cloud` server forwards to it when present.
- VS Code must be running (can be minimized); everything else in the plugin still works without it.
- Endpoint bound to 127.0.0.1, random port + per-launch secret in `%LOCALAPPDATA%\fno-studio\debug-endpoint.json`
  (user-only ACL).

## Tool design (same for A and B)

| Tool | Behaviour |
|---|---|
| `xpp_debug_start(breakpoints[], includeStandard?)` | Breakpoints as `{ objectType, objectName, method, line? \| text? }` (line within the method or a code fragment, never raw debug-source lines). Checks the deploy is current (stale → refuse with reason). Returns `sessionId`, bound/unbound breakpoints with messages. |
| `xpp_debug_wait(sessionId, timeoutSeconds ≤ 50)` | Returns `stopped` (thread, reason, top frames, element/method/line, ±5 source lines) or `running`. Never blocks past the MCP timeout. |
| `xpp_debug_stack(sessionId, depth ≤ 30)` | Frames as element/method/line. |
| `xpp_debug_variables(sessionId, frame, path?, depth ≤ 2)` | Locals/`this`/table buffers; table buffers summarized (non-empty fields, RecId, TableId); bounded size. |
| `xpp_debug_evaluate(sessionId, frame, expression)` | Side-effect-free evaluation only (vsdbg `context: 'watch'`); refuse assignments and method calls with obvious side effects. |
| `xpp_debug_step(sessionId, kind: over\|into\|out)` / `xpp_debug_continue(sessionId)` | Then `xpp_debug_wait`. |
| `xpp_debug_breakpoints(sessionId, set[], remove[])` | Change breakpoints during the session. |
| `xpp_debug_infolog(sessionId, since?)` | Infolog messages captured from output events. |
| `xpp_debug_stop(sessionId)` | Detach without terminating AXHost (`terminateDebuggee: false`). |

Triggering the code (the AI must run the scenario itself):
- `xpp_run_tests` (03): a SysTest that reaches the code; preferred, repeatable.
- Microsoft's Dynamics 365 ERP MCP server: `form_open_menu_item`, `form_set_control_values`, `form_click_control`,
  `api_invoke_action`, `data_*` (05 lists it as a companion server).
- OData / custom service call with the user's token.

## Safety (mandatory)

- **Frozen environment**: while stopped, the UDE serves nobody. Auto-continue and detach after an idle limit
  (default 120 s without a debug tool call; configurable), and always on session end. Surface "environment frozen
  since …" in every stopped result.
- Never on production: refuse unless `applicationdeploymenttype = OnlineDev` (or local dev AOS).
- Starting a session needs user permission (`PreToolUse` hook asks; 05).
- A monitor emits `stopped at <element.method:line>` / `session ended` so Claude is notified between turns.
- Bounded output everywhere (frames, variables, strings truncated).

## Verification

- Port the relevant parts of the extension's debug smoke checks; live run on the test UDE: breakpoint in a
  `testcust` class, trigger with a SysTest, inspect a table buffer, step over, continue, stop. Standard-code
  breakpoint repeat of the known-good case (PurchTable `init`).
- Kill tests: Claude Code exits mid-session → proxy process stopped, AXHost not left frozen (reuse
  `stopOrphanedProxies`).
