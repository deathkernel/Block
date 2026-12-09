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
$BackupPath = Join-Path $BackupDirectory "incognito-policy-$Scope-backup.json"

if ($Scope -eq "CurrentUser") {
    $RegistryHive = [Microsoft.Win32.RegistryHive]::CurrentUser
    $OtherHive = [Microsoft.Win32.RegistryHive]::LocalMachine
    $OtherScope = "Machine"
} else {
    $RegistryHive = [Microsoft.Win32.RegistryHive]::LocalMachine
    $OtherHive = [Microsoft.Win32.RegistryHive]::CurrentUser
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
        AppliedValue = 1
        CapturedAt = (Get-Date).ToString("o")
    }
    $record | ConvertTo-Json | Set-Content -Path $BackupPath -Encoding UTF8
    Write-Host "Backup saved to: $BackupPath"
}

switch ($Action) {
    "Status" {
        $target = Get-PolicyStateForHive $RegistryHive
        $other = Get-PolicyStateForHive $OtherHive
        if ($target.Exists) {
            Write-Host "$Scope policy: $PolicyName = $($target.Value) ($($target.Kind))."
        } else {
            Write-Host "No explicit $PolicyName value found at $Scope scope."
        }
        if ($other.Exists) {
            Write-Warning "$OtherScope scope also defines $PolicyName = $($other.Value) ($($other.Kind)). Inspect chrome://policy before changing either scope."
        }
        Write-Host "This is registry scope status, not proof of the effective Chrome policy. Verify chrome://policy."
    }

    "Apply" {
        Assert-ElevatedForMachineScope
        $state = Get-PolicyStateForHive $RegistryHive
        $other = Get-PolicyStateForHive $OtherHive

        if ($other.Exists) {
            throw "An explicit $PolicyName policy exists at $OtherScope scope. No changes made. Inspect chrome://policy and resolve the existing policy before applying another scope."
        }
        if ($state.Exists -and -not $Force) {
            throw "An existing $Scope policy value ($($state.Value)) was found. No changes made. Inspect it first; use -Force only if you intentionally want to replace this value."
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

        $verified = Get-PolicyStateForHive $RegistryHive
        if (-not $verified.Exists -or [int]$verified.Value -ne 1 -or $verified.Kind -ne "DWord") {
            throw "Policy read-back verification failed. Inspect the registry and chrome://policy."
        }
        Write-Host "Registry value applied and read-back verified: $PolicyName = 1 ($Scope)."
        Write-Host "Fully restart Chrome, then verify chrome://policy shows value 1 and status OK."
        Write-Warning "Already-open Incognito windows may remain open."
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

        $current = Get-PolicyStateForHive $RegistryHive
        $isStillOurs = $current.Exists -and
            $current.Kind -eq "DWord" -and
            [int]$current.Value -eq [int]$backup.AppliedValue
        if (-not $isStillOurs -and -not $Force) {
            throw "The current policy is no longer the value FOCUS LOCK applied. Restore stopped to avoid overwriting a later administrator/user change. Inspect the policy; use -Force only if you intentionally want to restore the saved backup."
        }

        if ($backup.PreviouslyExisted) {
            $baseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
                $RegistryHive,
                [Microsoft.Win32.RegistryView]::Default
            )
            try {
                $key = $baseKey.CreateSubKey($PolicySubPath, $true)
                try {
                    $kind = [Enum]::Parse([Microsoft.Win32.RegistryValueKind], [string]$backup.PreviousKind)
                    $key.SetValue($PolicyName, $backup.PreviousValue, $kind)
                } finally {
                    $key.Dispose()
                }
            } finally {
                $baseKey.Dispose()
            }
            Write-Host "Restored the saved previous policy value: $($backup.PreviousValue)."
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
        Write-Host "Restart Chrome and verify the effective result at chrome://policy."
    }
}
