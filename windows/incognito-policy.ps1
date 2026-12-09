[CmdletBinding()]
param(
    [ValidateSet("Status", "Apply", "Restore")]
    [string]$Action = "Status",

    [ValidateSet("CurrentUser", "Machine")]
    [string]$Scope = "CurrentUser",

    [switch]$Force
)

$ErrorActionPreference = "Stop"
$PolicyName = "IncognitoModeAvailability"
$PolicySubPath = "Software\Policies\Google\Chrome"
$BackupDirectory = Join-Path $env:LOCALAPPDATA "FOCUS-LOCK"
$BackupPath = Join-Path $BackupDirectory "incognito-policy-backup.json"

if ($Scope -eq "CurrentUser") {
    $RegistryHive = [Microsoft.Win32.RegistryHive]::CurrentUser
} else {
    $RegistryHive = [Microsoft.Win32.RegistryHive]::LocalMachine
}

function Get-PolicyState {
    $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
        $RegistryHive,
        [Microsoft.Win32.RegistryView]::Default
    )
    try {
        $key = $baseKey.OpenSubKey($PolicySubPath, $false)
        if ($null -eq $key) {
            return [pscustomobject]@{ Exists = $false; Value = $null; Kind = $null }
        }
        try {
            $exists = $key.GetValueNames() -contains $PolicyName
            if (-not $exists) {
                return [pscustomobject]@{ Exists = $false; Value = $null; Kind = $null }
            }
            return [pscustomobject]@{
                Exists = $true
                Value = $key.GetValue($PolicyName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                Kind = $key.GetValueKind($PolicyName).ToString()
            }
        } finally {
            $key.Dispose()
        }
    } finally {
        $baseKey.Dispose()
    }
}

function Assert-ElevatedForMachineScope {
    if ($Scope -ne "Machine") { return }
    $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = [Security.Principal.WindowsPrincipal]::new($identity)
    if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw "Machine scope requires an elevated PowerShell session. Re-run PowerShell as Administrator."
    }
}

function Save-Backup($State) {
    if (-not (Test-Path $BackupDirectory)) {
        New-Item -ItemType Directory -Path $BackupDirectory -Force | Out-Null
    }
    $record = [pscustomobject]@{
        Scope = $Scope
        RegistryPath = "$RegistryHive\$PolicySubPath"
        PolicyName = $PolicyName
        PreviouslyExisted = [bool]$State.Exists
        PreviousValue = $State.Value
        PreviousKind = $State.Kind
        CapturedAt = (Get-Date).ToString("o")
    }
    $record | ConvertTo-Json | Set-Content -Path $BackupPath -Encoding UTF8
    Write-Host "Backup saved to: $BackupPath"
}

switch ($Action) {
    "Status" {
        $state = Get-PolicyState
        if ($state.Exists) {
            Write-Host "Policy found: $PolicyName = $($state.Value) ($($state.Kind)) at $Scope scope."
        } else {
            Write-Host "No explicit $PolicyName value found at $Scope scope."
        }
        Write-Host "Effective Chrome policy can also be checked at chrome://policy."
    }

    "Apply" {
        Assert-ElevatedForMachineScope
        $state = Get-PolicyState
        if ($state.Exists -and -not $Force) {
            throw "An existing policy value ($($state.Value)) was found. No changes made. Inspect it first; use -Force only when you intentionally want to replace it."
        }

        Save-Backup -State $state
        $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
            $RegistryHive,
            [Microsoft.Win32.RegistryView]::Default
        )
        try {
            $key = $baseKey.CreateSubKey($PolicySubPath, $true)
            try {
                $key.SetValue($PolicyName, 1, [Microsoft.Win32.RegistryValueKind]::DWord)
            } finally {
                $key.Dispose()
            }
        } finally {
            $baseKey.Dispose()
        }
        $verified = Get-PolicyState
        if (-not $verified.Exists -or [int]$verified.Value -ne 1) {
            throw "Policy read-back verification failed. Inspect the registry and chrome://policy."
        }
        Write-Host "Applied and verified $PolicyName = 1 ($Scope). Fully restart Chrome, then verify chrome://policy."
        Write-Warning "Already-open Incognito windows may remain open. This policy prevents new Incognito sessions after Chrome applies it."
    }

    "Restore" {
        Assert-ElevatedForMachineScope
        if (-not (Test-Path $BackupPath)) {
            throw "No backup file found at $BackupPath. Nothing restored."
        }
        $backup = Get-Content -Path $BackupPath -Raw | ConvertFrom-Json
        if ($backup.Scope -ne $Scope) {
            throw "Backup scope is '$($backup.Scope)', but requested scope is '$Scope'. Use the matching scope."
        }
        if ($backup.PreviouslyExisted) {
            $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
                $RegistryHive,
                [Microsoft.Win32.RegistryView]::Default
            )
            try {
                $key = $baseKey.CreateSubKey($PolicySubPath, $true)
                try {
                    $kind = [Microsoft.Win32.RegistryValueKind]::$($backup.PreviousKind)
                    $key.SetValue($PolicyName, $backup.PreviousValue, $kind)
                } finally {
                    $key.Dispose()
                }
            } finally {
                $baseKey.Dispose()
            }
            Write-Host "Restored previous policy value: $($backup.PreviousValue)"
        } else {
            $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
                $RegistryHive,
                [Microsoft.Win32.RegistryView]::Default
            )
            try {
                $key = $baseKey.OpenSubKey($PolicySubPath, $true)
                if ($null -ne $key) {
                    try { $key.DeleteValue($PolicyName, $false) } finally { $key.Dispose() }
                }
            } finally {
                $baseKey.Dispose()
            }
            Write-Host "Removed the policy value created by FOCUS LOCK."
        }
        Write-Host "Restart Chrome and verify chrome://policy."
    }
}