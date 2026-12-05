<#
.SYNOPSIS
    Build HDFR on Windows by running build.py inside WSL2.

.DESCRIPTION
    The ARM cross compiler and the Go toolchain run on Linux, so this wrapper
    locates the repository from a WSL point of view and runs:

        python3 build.py [--check] [--clean]

    Install prerequisites inside WSL2 first - see BUILDING.md.

.EXAMPLE
    .\build.ps1
    .\build.ps1 -Check
    .\build.ps1 -Clean -Distro Ubuntu-24.04
#>
[CmdletBinding()]
param(
    [switch]$Check,
    [switch]$Clean,
    [switch]$SkipVerify,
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

# Confirm at least one distribution is present.
& wsl.exe @wslArgs -e true 2>$null
if ($LASTEXITCODE -ne 0) {
    Fail "no WSL distribution available. Run 'wsl --list --verbose' and 'wsl --install -d Ubuntu'."
}

$winPath = (Resolve-Path $PSScriptRoot).Path
$linuxPath = (& wsl.exe @wslArgs -e wslpath -a $winPath).Trim()
if ($LASTEXITCODE -ne 0 -or -not $linuxPath) {
    Fail "could not translate '$winPath' to a WSL path."
}

$pyArgs = @("build.py")
if ($Check)      { $pyArgs += "--check" }
if ($Clean)      { $pyArgs += "--clean" }
if ($SkipVerify) { $pyArgs += "--skip-verify" }

$command = "cd " + ($linuxPath -replace "'", "'\''") + " && python3 " + ($pyArgs -join " ")
Write-Host "==> wsl ${linuxPath}: $command" -ForegroundColor Cyan

& wsl.exe @wslArgs -e bash -lc $command
exit $LASTEXITCODE
