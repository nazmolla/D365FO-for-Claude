# F&O Studio prerequisite check (SessionStart hook). Plain Windows PowerShell 5.1, so it runs even when Node.js is
# missing and the plugin's MCP servers cannot start. It only reads: no installs, no network, no sign-in. Its stdout
# becomes context for Claude. It never fails the session.
$ErrorActionPreference = 'SilentlyContinue'
try {
    $missing = New-Object System.Collections.Generic.List[string]
    $optional = New-Object System.Collections.Generic.List[string]
    $hasWinget = [bool](Get-Command winget -ErrorAction SilentlyContinue)
    function Get-InstallHint([string]$id, [string]$url) {
        if ($hasWinget) { return "winget install --id $id -e --accept-source-agreements --accept-package-agreements" }
        return "download and run the installer from $url"
    }

    $node = Get-Command node -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    $nodeMajor = 0
    $nodeVersion = ''
    if ($node) {
        $nodeVersion = (& $node.Source --version 2>$null | Out-String).Trim()
        if ($nodeVersion -match '^v(\d+)\.') { $nodeMajor = [int]$Matches[1] }
    }
    if ($nodeMajor -lt 20) {
        $found = if ($node) { "found $nodeVersion" } else { 'not found on PATH' }
        $missing.Add("Node.js 20 or later ($found). Both F&O Studio MCP servers need it, so no F&O Studio tools are available until it is installed. Install: $(Get-InstallHint 'OpenJS.NodeJS.LTS' 'https://nodejs.org'). Then fully quit and reopen Claude so it sees the new PATH.")
    }

    $release = (Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\NET Framework Setup\NDP\v4\Full' -Name Release).Release
    if (-not $release -or $release -lt 528040) {
        $missing.Add('.NET Framework 4.8 (the metadata server needs it; included in current Windows 10 and 11). Install: https://dotnet.microsoft.com/download/dotnet-framework/net48')
    }

    if (-not (Get-Command az -ErrorAction SilentlyContinue)) {
        $missing.Add("Azure CLI (environment, OData, ERP MCP and data tools sign in with it). Install: $(Get-InstallHint 'Microsoft.AzureCLI' 'https://aka.ms/installazurecliwindows'). Then reopen Claude; the user signs in with az login.")
    } else {
        $azureDir = if ($env:AZURE_CONFIG_DIR) { $env:AZURE_CONFIG_DIR } else { Join-Path $env:USERPROFILE '.azure' }
        $profileFile = Join-Path $azureDir 'azureProfile.json'
        $signedIn = $false
        if (Test-Path $profileFile) {
            $azureProfile = (Get-Content $profileFile -Raw -Encoding UTF8).TrimStart([char]0xFEFF) | ConvertFrom-Json
            $signedIn = @($azureProfile.subscriptions).Count -gt 0
        }
        if (-not $signedIn) {
            $optional.Add('Azure CLI is not signed in. The USER runs this in their own terminal (a browser opens for sign-in): az login --tenant <tenant id or domain> --allow-no-subscriptions. Never sign in for them or ask for credentials.')
        }
    }

    $edge = @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe") |
        Where-Object { $_ -and (Test-Path $_) }
    if (-not $edge) {
        $optional.Add("Microsoft Edge (only for approved browser tests). Install: $(Get-InstallHint 'Microsoft.Edge' 'https://www.microsoft.com/edge').")
    }

    $studioHome = if ($env:FNO_STUDIO_HOME) { $env:FNO_STUDIO_HOME } elseif ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'fno-studio' } else { $null }
    if ($studioHome -and -not (Test-Path (Join-Path $studioHome 'browser\node_modules\playwright-core\package.json'))) {
        $optional.Add("Playwright Core runtime (only for approved browser tests; the .mcpb extension already includes it). Install: npm install --prefix `"$studioHome\browser`" --ignore-scripts playwright-core@1.58.2")
    }

    $configured = $false
    if ($studioHome) {
        $settingsFile = Join-Path $studioHome 'settings.json'
        if (Test-Path $settingsFile) {
            $settings = (Get-Content $settingsFile -Raw -Encoding UTF8).TrimStart([char]0xFEFF) | ConvertFrom-Json
            $configured = [bool]($settings.config -or $settings.packagesFolder)
        }
        if (-not $configured) { $configured = Test-Path (Join-Path $studioHome 'configs\environments.json') }
    }
    if (-not $configured) {
        $configured = [bool](Get-ItemProperty 'HKCU:\Software\Microsoft\Dynamics\AX7\Development\Configurations' -Name CurrentMetadataConfig).CurrentMetadataConfig
    }
    if (-not $configured) {
        $optional.Add('No D365FO environment or metadata folder is set up yet (offline functional tools work without one). Once Node.js and the Azure CLI sign-in are in place, offer xpp_connect_environment for a unified developer environment, or ask for the PackagesLocalDirectory folder and save it with fno_configure.')
    }

    if ($missing.Count -eq 0 -and $optional.Count -eq 0) {
        Write-Output 'F&O Studio prerequisites: all present (Node.js, .NET Framework 4.8, Azure CLI signed in, Edge, browser runtime, environment set up).'
        exit 0
    }
    Write-Output 'F&O Studio prerequisite check (plugin SessionStart hook; read-only, nothing was installed):'
    if ($missing.Count -gt 0) {
        Write-Output 'REQUIRED, missing:'
        $missing | ForEach-Object { Write-Output "- $_" }
    }
    if ($optional.Count -gt 0) {
        Write-Output 'Recommended or needed for some features:'
        $optional | ForEach-Object { Write-Output "- $_" }
    }
    Write-Output 'Instructions for Claude: if a REQUIRED item is missing, tell the user at the start of your first reply; otherwise mention the other items when the user first works on Dynamics 365 / F&O. Say briefly what each is for and offer to install it. Install only after the user explicitly agrees, one command at a time, with your terminal tool if you have one (otherwise give the exact command for them to run). Winget may show a Windows admin prompt the user must accept. Never run az login or handle credentials for the user. After installing Node.js or the Azure CLI, the user must fully quit and reopen Claude. The fno-setup skill has the details.'
} catch {
    Write-Output 'F&O Studio prerequisite check could not complete; if the F&O Studio tools are missing, use the fno-setup skill.'
}
exit 0
