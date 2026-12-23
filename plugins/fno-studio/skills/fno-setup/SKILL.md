---
name: fno-setup
description: "Install and check F&O Studio's prerequisites (Node.js 20+, Azure CLI and sign-in, .NET Framework 4.8, Microsoft Edge, Playwright Core) and connect a Dynamics 365 Finance & Operations environment. Use when F&O Studio tools are missing or fail to start, after installing the plugin, or when the user asks how to set it up."
---

# Set up F&O Studio

Use this when the F&O Studio tools (`fno_*`, `xpp_*`) are missing or fail, right after the plugin is installed, or when
the user asks what F&O Studio needs. The plugin's start-up check (a read-only PowerShell hook) may already have listed
what is missing; trust a fresh check over memory.

## Rules

- **Install only with explicit permission**, one item at a time, after saying what it is and why it is needed.
- Use your terminal tool if you have one; otherwise give the user the exact command to run in PowerShell.
- `winget` may show a Windows administrator (UAC) prompt: the user must accept it. Never try to bypass it.
- **Never sign in for the user**, never ask for passwords, tokens or secrets. The user runs `az login` in their own
  terminal and signs in in the browser.
- After installing Node.js or the Azure CLI, the user must **fully quit and reopen Claude** (PATH changes only reach new
  processes). Say so; don't keep retrying the tools before that.
- Never change a D365FO environment as part of setup.

## Check

Run in PowerShell (read-only):

```powershell
node --version                      # needs v20 or later
az version --query '"azure-cli"'    # Azure CLI installed
az account show --query user.name   # signed in (an error means: not signed in)
(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full').Release   # 528040 or more = .NET 4.8
Test-Path "${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe"              # Edge, for browser tests
```

When the F&O Studio tools are running, `fno_status` shows the configuration, mode and Azure CLI account.

## Prerequisites

| Item | Needed for | Install |
|---|---|---|
| Windows | everything | |
| **Node.js 20+** on `PATH` | both plugin MCP servers: without it **no F&O Studio tools** load (the `.mcpb` extensions use Claude Desktop's own Node.js) | `winget install --id OpenJS.NodeJS.LTS -e` or https://nodejs.org |
| .NET Framework 4.8 | the metadata server (included in current Windows 10 and 11) | https://dotnet.microsoft.com/download/dotnet-framework/net48 |
| **Azure CLI**, signed in | environment, OData, ERP MCP, data and deploy tools | `winget install --id Microsoft.AzureCLI -e`, then the user runs `az login --tenant <tenant> --allow-no-subscriptions` |
| Microsoft Edge | approved browser tests only | `winget install --id Microsoft.Edge -e` |
| Playwright Core 1.58.2 | approved browser tests from the plugin (already inside the `fno-cloud` `.mcpb`) | `npm install --prefix "$env:LOCALAPPDATA\fno-studio\browser" --ignore-scripts playwright-core@1.58.2` |

Offline tools (setup comparison, migration and CSV checks, Task Recorder and RSAT inspection, test drafts) need only
Node.js. Add `--accept-source-agreements --accept-package-agreements` to `winget` when running it non-interactively.

## Connect an environment

After Node.js and the sign-in are in place (and Claude was reopened):

1. **Unified developer environment**: `xpp_environments` lists what is on the machine, `xpp_select_environment` picks
   one, and `xpp_connect_environment` downloads the metadata of a new one (about 16 GB of free disk space needed).
2. **Folders**: ask for the PackagesLocalDirectory folder (and optionally the custom metadata folder and
   cross-reference database) and save them with `fno_configure`.
3. Business data, ERP MCP and approved functional actions stay off until the **user** turns them on (`allowData` in
   `%LOCALAPPDATA%\fno-studio\settings.json`, and the `FNO_STUDIO_ERP_URL` environment variable); see the plugin
   README. Never change those switches for them.

Finish with `fno_status` and tell the user what works now and what is still missing.
