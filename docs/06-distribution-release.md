# 06 Distribution and release

## What ships

| Artifact | Contents | Where |
|---|---|---|
| Plugin (git) | `.claude-plugin/`, `.mcp.json`, launcher, `fno-cloud` (built JS), agents, skills, hooks, monitors, `server-manifest.json` (version + SHA-256 per file) | Plugin marketplace repo |
| Server zip | `XppVsCode.Server.exe` + its own DLLs + Pdb2Pdb, exactly what the VSIX carries in `server/bin` | GitHub release asset of [nazmolla/xpp-vscode](https://github.com/nazmolla/xpp-vscode/releases), same tag |

**Never** include Microsoft D365FO assemblies (hard rule); the existing release check "no Microsoft DLL in
`server/bin`" in [release.yml](../upstream/xpp-vscode/.github/workflows/release.yml) applies to the zip too. DebuggerProxy and
vsdbg are never redistributed: they come from the user's FinOps tools / environment.

## Marketplace

- Plugins install from a marketplace (a git repo with `.claude-plugin/marketplace.json`). Options (decision D5):
  1. `marketplace.json` + plugin folder inside `xpp-vscode` (`claude-plugin/`), one repo, one tag.
  2. Separate repo `nazmolla/fno-studio-claude` (this folder could become it).
- Install: `/plugin marketplace add nazmolla/xpp-vscode` then `/plugin install fno-studio@<marketplace>`.
- Later: submit to Anthropic's plugin directory (needs `icon`, `documentationUrl`, `privacyPolicyUrl`, … fields).

## Release pipeline (extend release.yml)

On tag `vX.Y.Z`:
1. Existing jobs build and test the server against the private CompilerPackage feed (unchanged).
2. New: zip `server/bin` → `fno-studio-server-X.Y.Z.zip`, compute SHA-256, upload to the release.
3. New: build `fno-cloud` and the launcher, run `build-agents.js --target claude`, write `server-manifest.json`,
   `claude plugin validate --strict`.
4. New: commit the plugin output to the marketplace location (or open a PR there), plugin `version` = X.Y.Z.
5. Existing: VSIX publish (unchanged; still manual `npx vsce publish --packagePath` while `VSCE_PAT` is unset).

## Signing

Same state as the extension: SignPath signs the exe only when `SIGNPATH_ORGANIZATION_ID` / `SIGNPATH_API_TOKEN`
exist. The plugin's hash check protects the download either way; an unsigned exe may still trigger SmartScreen /
Defender prompts when the launcher starts it (document it).

## Versioning and updates

- Plugin `version` pins users until it changes; the launcher downloads the matching server version on first start
  and keeps one previous version for rollback.
- The server's file metadata (Product, Version) stays as `build-server.ps1` writes it.

## Docs

- `README.md` of the plugin: requirements (Windows, D365FO dev environment or UDE with metadata, Node 20+,
  Claude Code version), install, `userConfig`, sign-in, data access opt-in, debugger requirements (04 option),
  companion ERP MCP server.
- Add a "Claude Code" section to [FEATURES.md](../upstream/xpp-vscode/docs/FEATURES.md) and the README when released.
