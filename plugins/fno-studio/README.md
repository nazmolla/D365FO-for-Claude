# F&O Studio (Claude plugin: Claude Code and Cowork)

Dynamics 365 Finance & Operations for **functional consultants first**, and for developers: Claude answers from your
environment's metadata through the F&O Studio MCP server. No Visual Studio or VS Code needed. **Read-only by default.**

- **Explain the standard**: processes, tables, forms, menu items, workflows, batch jobs; where a message comes from.
- **Security and licenses**: roles, duties, privileges, the license each needs.
- **Data questions**: where data comes from, which code writes it, relations, entities, data dictionaries, Fabric/BI.
- **Tests and reconciliations**: test scenarios from the standard's logic; runs, deploys and data with the cloud tools (`fno-cloud`).
- **Developers** (Allow changes on): elements in custom models, labels, projects, build, best practice, packages.
- **25 agents** (`fno-studio:<id>`): explainer, fit-gap, security, role designer, test scenarios, data investigator,
  developer, reviewer and more; the `fno-agents` skill says which fits.

## Install

Claude Code (2.1.275+):

```
/plugin marketplace add nazmolla/D365FO-for-Claude
/plugin install fno-studio@fno-studio
```

Cowork in Claude Desktop: Customize > Plugins > Add > **Add marketplace** `nazmolla/D365FO-for-Claude`, then add
**fno-studio**. Its two MCP servers run on your computer, so they load in Cowork sessions on your computer (not in plain
chat, which loads only the skills; use the `.mcpb` extensions there, see the repository README). Cowork doesn't prompt for
the options below: their defaults apply. A plugin added there also syncs to Claude Code.

Needs Windows and **Node.js 20+ on `PATH`** (the native Claude Code installer doesn't bring Node). The environment tools
need the **Azure CLI, signed in**: run `az login` once in your own terminal (you sign in in your browser). No tool signs
you in; `fno_status` shows the account.

## Options (`/config`, F&O Studio)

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

Order: `config`, then the folders, then the environment the cloud tools connected or selected
(`xpp_connect_environment` / `xpp_select_environment`), then `XPP_CONFIG`, then the configuration F&O Studio for VS Code
or Visual Studio registered, then the local AOS; otherwise the server explains how to connect or which folders to give.
Folders mode writes its own configuration under `%LOCALAPPDATA%\fno-studio\configs` (never the registry or Microsoft's
XPPConfig folder). With only folders (no `config`) there is no environment: the `fno-cloud` environment tools answer
NOT AVAILABLE.

The `fno_status` tool shows the configuration, project, rules, mode, server version and Azure CLI account (ask "F&O
Studio status"). In a terminal: `node <plugin folder>/launcher/launcher.js status`.

## Data

Everything runs on your computer. The server is downloaded once from the F&O Studio GitHub release (SHA-256 checked).
The environment tools call your environment's Dataverse and Microsoft's developer tools service with your Azure CLI
sign-in; business data is read only when you turn on `allowData` (the credential request then looks up this machine's
public IPv4 at checkip.amazonaws.com, as Visual Studio does). Nothing is sent anywhere else.

For live data and forms, add Microsoft's Dynamics 365 ERP MCP server next to this plugin.