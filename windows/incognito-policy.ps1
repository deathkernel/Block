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
$BackupPath = Join-Path $BackupDirectory "incognito-policy-backup-$Scope.json"

if ($Scope -eq "CurrentUser") {
    $RegistryHive = [Microsoft.Win32.RegistryHive]::CurrentUser
    $OtherRegistryHive = [Microsoft.Win32.RegistryHive]::LocalMachine
    $OtherScope = "Machine"
} else {
    $RegistryHive = [Microsoft.Win32.RegistryHive]::LocalMachine
    $OtherRegistryHive = [Microsoft.Win32.RegistryHive]::CurrentUser
    $OtherScope = "CurrentUser"
}

function Get-PolicyStateForHive([Microsoft.Win32.RegistryHive]$Hive) {
    $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
        $Hive,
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

function Get-PolicyState {
    return Get-PolicyStateForHive -Hive $RegistryHive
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
    if (Test-Path $BackupPath) {
        throw "A backup already exists at $BackupPath. Restore the previous change or move the backup before applying again; it will not be overwritten."
    }
    if (-not (Test-Path $BackupDirectory)) {
        New-Item -ItemType Directory -Path $BackupDirectory -Force | Out-Null
    }
    $record = [pscustomobject]@{
        Scope = $Scope
        RegistryPath = "$RegistryHive\$PolicySubPath"
        PolicyName = $PolicyName
        AppliedValue = 1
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
        $otherState = Get-PolicyStateForHive -Hive $OtherRegistryHive

        if ($state.Exists) {
            Write-Host "$Scope policy: $PolicyName = $($state.Value) ($($state.Kind))."
        } else {
            Write-Host "$Scope policy: no explicit value."
        }

        if ($otherState.Exists) {
            Write-Host "$OtherScope policy: $PolicyName = $($otherState.Value) ($($otherState.Kind))."
        } else {
            Write-Host "$OtherScope policy: no explicit value."
        }

        Write-Host "The effective Chrome policy must be confirmed at chrome://policy."
    }

    "Apply" {
        Assert-ElevatedForMachineScope

        $state = Get-PolicyState
        $otherState = Get-PolicyStateForHive -Hive $OtherRegistryHive

        if ($otherState.Exists) {
            throw "A policy value already exists at $OtherScope scope ($($otherState.Value), $($otherState.Kind)). No changes made. Inspect chrome://policy and resolve the existing policy before applying."
        }
        if ($state.Exists -and -not $Force) {
            throw "An existing $Scope policy value ($($state.Value), $($state.Kind)) was found. No changes made. Inspect it first; use -Force only when you intentionally want to replace it."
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
        if (-not $verified.Exists -or [int]$verified.Value -ne 1 -or $verified.Kind -ne "DWord") {
            throw "Policy read-back verification failed. Inspect the registry and chrome://policy."
        }

        Write-Host "Applied and verified $PolicyName = 1 ($Scope). Fully restart Chrome, then verify chrome://policy."
        Write-Warning "Already-open Incognito windows may remain open. This policy prevents new Incognito sessions after Chrome applies it."
    }

    "Restore" {
        Assert-ElevatedForMachineScope

        if (-not (Test-Path $BackupPath)) {
            throw "No $Scope backup file found at $BackupPath. Nothing restored."
        }

        $backup = Get-Content -Path $BackupPath -Raw | ConvertFrom-Json
        if ($backup.Scope -ne $Scope -or $backup.PolicyName -ne $PolicyName) {
            throw "Backup identity does not match the requested policy scope. Nothing restored."
        }

        $current = Get-PolicyState
        $isStillOurs = $current.Exists -and
            [int]$current.Value -eq [int]$backup.AppliedValue -and
            $current.Kind -eq "DWord"

        if (-not $isStillOurs -and -not $Force) {
            throw "The current policy is not the FOCUS LOCK value (DWORD 1). It may have been changed by another administrator or policy tool. No changes made. Use -Force only after reviewing the current state."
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
            Write-Host "Restored previous $Scope policy value: $($backup.PreviousValue) ($($backup.PreviousKind))."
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
            Write-Host "Removed the $Scope policy value created by FOCUS LOCK."
        }

        Write-Host "Restart Chrome and verify chrome://policy. Backup retained at $BackupPath."
    }
}
