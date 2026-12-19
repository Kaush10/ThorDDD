param(
    [switch]$Spawn,
    [int]$WatchParentPid = 0,
    [string]$StateFile = '',
    [string]$DoneFile = ''
)

$ErrorActionPreference = 'SilentlyContinue'

function Quote-Arg([string]$s) {
    if ([string]::IsNullOrEmpty($s)) { return '""' }
    if ($s -notmatch '[\s"]') { return $s }
    $escaped = [regex]::Replace($s, '(\\*)"', '$1$1\"')
    $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
    return '"' + $escaped + '"'
}

if ($Spawn) {
    $statePath = $env:THORDOCK_STATE_FILE
    $donePath = $env:THORDOCK_DONE_FILE
    if ([string]::IsNullOrWhiteSpace($statePath) -or [string]::IsNullOrWhiteSpace($donePath)) {
        exit 0
    }

    # Find the cmd.exe PID running ThorDock.bat (parent of this powershell process)
    $parentPid = 0
    try {
        $me = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId=$PID"
        if ($me -and $me.ParentProcessId) {
            $parentPid = [int]$me.ParentProcessId
        }
    } catch {
        try {
            $me = Get-WmiObject -Class Win32_Process -Filter "ProcessId=$PID"
            if ($me -and $me.ParentProcessId) {
                $parentPid = [int]$me.ParentProcessId
            }
        } catch {
            $parentPid = 0
        }
    }

    if ($parentPid -le 0) {
        exit 0
    }

    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if (-not (Test-Path -LiteralPath $psExe)) {
        $psExe = 'powershell.exe'
    }

    $argLine = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ' + (Quote-Arg $PSCommandPath) +
        ' -WatchParentPid ' + $parentPid +
        ' -StateFile ' + (Quote-Arg $statePath) +
        ' -DoneFile ' + (Quote-Arg $donePath)

    # Spawn detached via ShellExecuteEx (no inherited console, no inherited stdio pipes, full env)
    Start-Process -FilePath $psExe -ArgumentList $argLine -WindowStyle Hidden | Out-Null
    exit 0
}

# Watch mode: wait for ThorDock.bat's cmd.exe to exit, then run cleanup if DoneFile is absent
if ($WatchParentPid -le 0 -or [string]::IsNullOrWhiteSpace($StateFile)) {
    exit 0
}

try {
    $parentProc = [System.Diagnostics.Process]::GetProcessById($WatchParentPid)
    if ($parentProc -and -not $parentProc.HasExited) {
        $parentProc.WaitForExit()
    }
} catch {
    # Parent already exited
}

# Brief grace period in case cmd.exe wrote DoneFile right before exiting
Start-Sleep -Milliseconds 150

if (-not [string]::IsNullOrWhiteSpace($DoneFile) -and (Test-Path -LiteralPath $DoneFile)) {
    Remove-Item -LiteralPath $DoneFile -Force -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
    exit 0
}

if (-not (Test-Path -LiteralPath $StateFile)) {
    exit 0
}

$state = @{}
foreach ($line in [System.IO.File]::ReadLines($StateFile)) {
    $idx = $line.IndexOf('=')
    if ($idx -gt 0) {
        $k = $line.Substring(0, $idx).Trim()
        $v = $line.Substring($idx + 1)
        $state[$k] = $v
    }
}

# 1. Terminate tracked scrcpy PIDs (verify process name to avoid PID-reuse kills)
foreach ($pidKey in @('TOP_PID', 'BOTTOM_PID')) {
    $rawPid = $state[$pidKey]
    $parsedPid = 0
    if (-not [string]::IsNullOrWhiteSpace($rawPid) -and [int]::TryParse($rawPid.Trim(), [ref]$parsedPid) -and $parsedPid -gt 0) {
        $targetProc = Get-Process -Id $parsedPid -ErrorAction SilentlyContinue
        if ($targetProc -and $targetProc.ProcessName -like 'scrcpy*') {
            & taskkill.exe /PID $parsedPid /T /F 2>$null | Out-Null
        }
    }
}

# 2. Restore Android display overrides & stay-awake if modified
$adbPath = $state['ADB_PATH']
$serial = $state['ACTIVE_SERIAL']
$rawBottomDisp = if ($state['BOTTOM_DISPLAY_ID']) { $state['BOTTOM_DISPLAY_ID'].Trim() } else { '' }
$bottomDisp = if ($rawBottomDisp -match '^\d+$') { $rawBottomDisp } else { '4' }

if ($state['ANDROID_MODIFIED'] -eq '1' -and -not [string]::IsNullOrWhiteSpace($adbPath) -and (Test-Path -LiteralPath $adbPath) -and -not [string]::IsNullOrWhiteSpace($serial)) {
    & $adbPath -s $serial get-state 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) {
        & $adbPath -s $serial shell wm size reset -d $bottomDisp 2>$null | Out-Null
        & $adbPath -s $serial shell wm density reset -d $bottomDisp 2>$null | Out-Null
        & $adbPath -s $serial shell settings put global stay_on_while_plugged_in 0 2>$null | Out-Null
        & $adbPath -s $serial shell input keyevent 223 2>$null | Out-Null
    }
}

# 3. Remove Thor virtual desktop & restore original desktop if created
$vdPath = $state['VD_PATH']
$vdName = $state['THOR_VD_NAME']
$rawOrigVd = if ($state['ORIG_VD']) { $state['ORIG_VD'].Trim() } else { '' }
$origVd = if ($rawOrigVd -match '^\d+$') { $rawOrigVd } else { '0' }

if ($state['VD_CREATED'] -eq '1' -and -not [string]::IsNullOrWhiteSpace($vdPath) -and (Test-Path -LiteralPath $vdPath)) {
    if (-not [string]::IsNullOrWhiteSpace($vdName)) {
        & $vdPath "/Remove:$vdName" 2>$null | Out-Null
    }
    & $vdPath "/Switch:$origVd" 2>$null | Out-Null
    if ($LASTEXITCODE -lt 0 -and $origVd -ne '0') {
        & $vdPath '/Switch:0' 2>$null | Out-Null
    }
}

Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
if (-not [string]::IsNullOrWhiteSpace($DoneFile)) {
    Remove-Item -LiteralPath $DoneFile -Force -ErrorAction SilentlyContinue
}
exit 0
