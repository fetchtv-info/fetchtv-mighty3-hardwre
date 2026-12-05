<#
.SYNOPSIS
    Stage, install or uninstall HDFR on a box, by running tools/hdfrctl.py inside WSL2.

.DESCRIPTION
    Wrapper only: the work is done by tools/hdfrctl.py, which talks to the box's
    telnet shell. Everything is passed through unchanged, so the menu appears in
    this console.

.EXAMPLE
    .\hdfrctl.ps1
    .\hdfrctl.ps1 -TargetHost 10.1.1.94 -TargetPort 2323
    .\hdfrctl.ps1 -Action stage
    .\hdfrctl.ps1 -Action install -Start -Yes
    .\hdfrctl.ps1 -Action uninstall
    .\hdfrctl.ps1 -Action status
#>
[CmdletBinding()]
param(
    [string]$TargetHost = "",
    [int]$TargetPort = 0,
    [ValidateSet("", "stage", "install", "uninstall", "status")]
    [string]$Action = "",
    [switch]$Start,
    [switch]$Yes,
    [string]$Distro = ""
)

$ErrorActionPreference = "Stop"

function Fail($message) {
    Write-Host "error: $message" -ForegroundColor Red
    exit 1
}

if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
    Fail "WSL is not installed. Install WSL2 (wsl --install) and a Linux distribution, then re-run."
}

$wslArgs = @()
if ($Distro) { $wslArgs += @("-d", $Distro) }

& wsl.exe @wslArgs -e true 2>$null
if ($LASTEXITCODE -ne 0) {
    Fail "no WSL distribution available. Run 'wsl --list --verbose' and 'wsl --install -d Ubuntu'."
}

$winPath = (Resolve-Path $PSScriptRoot).Path
$linuxRaw = & wsl.exe @wslArgs -e wslpath -a $winPath
$linuxPath = ""
if ($linuxRaw) { $linuxPath = ($linuxRaw -join "`n").Trim() }
if ($LASTEXITCODE -ne 0 -or -not $linuxPath) {
    Fail "could not translate '$winPath' to a WSL path."
}

$pyArgs = @("tools/hdfrctl.py")
if ($TargetHost) { $pyArgs += @("--host", $TargetHost) }
if ($TargetPort -gt 0) { $pyArgs += @("--port", "$TargetPort") }
if ($Action) { $pyArgs += @("--action", $Action) }
if ($Start) { $pyArgs += "--start" }
if ($Yes) { $pyArgs += "--yes" }

$quotedPath = "'" + ($linuxPath -replace "'", "'\''") + "'"
$command = "cd " + $quotedPath + " && python3 " + ($pyArgs -join " ")
Write-Host "==> wsl ${linuxPath}: $command" -ForegroundColor Cyan

& wsl.exe @wslArgs -e bash -lc $command
exit $LASTEXITCODE
