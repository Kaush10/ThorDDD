param(
    [switch]$Spawn,
    [switch]$StopStreams,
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
    $ErrorActionPreference = 'Stop'
    $statePath = $env:THORDOCK_STATE_FILE
    $donePath = $env:THORDOCK_DONE_FILE
    if ([string]::IsNullOrWhiteSpace($statePath) -or [string]::IsNullOrWhiteSpace($donePath)) {
        exit 1
    }

    # Write UTF-8 once. Later steps append only their own recovery data.
    [IO.File]::WriteAllLines($statePath, [string[]]@(
        "ADB_PATH=$env:ADB_PATH"
        "VD_PATH=$env:VD"
        "ACTIVE_SERIAL=$env:ACTIVE_SERIAL"
        "BOTTOM_DISPLAY_ID=$env:BOTTOM_DISPLAY_ID"
        "ANDROID_MODIFIED=1"
        "THOR_VD_NAME=$env:THOR_VD_NAME"
    ))

    $psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if (-not (Test-Path -LiteralPath $psExe)) {
        $psExe = 'powershell.exe'
    }

    $argLine = '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File ' + (Quote-Arg $PSCommandPath) +
        ' -StateFile ' + (Quote-Arg $statePath) +
        ' -DoneFile ' + (Quote-Arg $donePath)

    # Spawn detached via ShellExecuteEx (no inherited console, no inherited stdio pipes, full env)
    Start-Process -FilePath $psExe -ArgumentList $argLine -WindowStyle Hidden | Out-Null
    exit 0
}

if (-not $StateFile -or (-not $StopStreams -and -not $DoneFile -and $WatchParentPid -le 0)) {
    exit 1
}

if (-not $StopStreams) {
    if ($WatchParentPid -gt 0) {
        try { [System.Diagnostics.Process]::GetProcessById($WatchParentPid).WaitForExit() }
        catch { } # Parent already exited
    }

    # The caller's cmd can outlive the batch, and a launcher can outlive cmd.
    # Reading without write sharing waits for both to release the session file.
    $outcome = ''
    while ($DoneFile -and (Test-Path -LiteralPath $DoneFile)) {
        try {
            $outcome = [IO.File]::ReadAllText($DoneFile).Trim()
            break
        } catch [IO.IOException] {
            Start-Sleep -Milliseconds 250
        }
    }
    if ($outcome -in 'done', 'failed') {
        Remove-Item -LiteralPath $DoneFile -Force -ErrorAction SilentlyContinue
        if ($outcome -eq 'failed') { exit 1 }
        Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue
        exit 0
    }
}

if (-not (Test-Path -LiteralPath $StateFile)) {
    exit 1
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

# A PID can be reused even by a second copy of the same executable.
$failed = 0
foreach ($stream in @('TOP', 'BOTTOM')) {
    $expected = [Environment]::GetEnvironmentVariable("${stream}_PID")
    if ($StopStreams -and $expected -and ($state["${stream}_PID"] -ne $expected -or
            $state["${stream}_STARTED"] -notmatch '^[1-9][0-9]*$')) {
        $failed = 1
        continue
    }
    $parsedPid = 0
    if (-not [int]::TryParse($state["${stream}_PID"], [ref]$parsedPid) -or $parsedPid -le 0) { continue }
    $proc = Get-Process -Id $parsedPid -ErrorAction SilentlyContinue
    if ($proc -and $proc.ProcessName -eq 'scrcpy') {
        try {
            if ($proc.StartTime.ToFileTimeUtc().ToString() -eq $state["${stream}_STARTED"]) {
                $proc.Kill()
                if (-not $proc.WaitForExit(5000)) { $failed = 1 }
            }
        } catch {
            if (-not $proc.HasExited) { $failed = 1 }
        }
    }
}
if ($StopStreams) { exit $failed }

# 2. Restore Android display overrides & stay-awake if modified
$adbPath = $state['ADB_PATH']
$serial = $state['ACTIVE_SERIAL']
$rawBottomDisp = if ($state['BOTTOM_DISPLAY_ID']) { $state['BOTTOM_DISPLAY_ID'].Trim() } else { '' }
$bottomDisp = if ($rawBottomDisp -match '^[1-9][0-9]?$' -and [int]$rawBottomDisp -le 64) { $rawBottomDisp } else { '4' }

if ($state['ANDROID_MODIFIED'] -eq '1' -and -not [string]::IsNullOrWhiteSpace($adbPath) -and (Test-Path -LiteralPath $adbPath) -and -not [string]::IsNullOrWhiteSpace($serial)) {
    & $adbPath -s $serial get-state 2>$null | Out-Null
    if ($LASTEXITCODE -eq 0) {
        & $adbPath -s $serial shell wm size reset -d $bottomDisp 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { $failed = 1 }
        & $adbPath -s $serial shell wm density reset -d $bottomDisp 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { $failed = 1 }
        & $adbPath -s $serial shell settings put global stay_on_while_plugged_in 0 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { $failed = 1 }
        & $adbPath -s $serial shell input keyevent 223 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { $failed = 1 }
    } else {
        $failed = 1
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
        if ($LASTEXITCODE -lt 0) { $failed = 1 }
    }
    & $vdPath "/Switch:$origVd" 2>$null | Out-Null
    if ($LASTEXITCODE -lt 0 -and $origVd -ne '0') {
        & $vdPath '/Switch:0' 2>$null | Out-Null
    }
    if ($LASTEXITCODE -lt 0) { $failed = 1 }
}

if (-not $failed) { Remove-Item -LiteralPath $StateFile -Force -ErrorAction SilentlyContinue }
if (-not [string]::IsNullOrWhiteSpace($DoneFile)) {
    Remove-Item -LiteralPath $DoneFile -Force -ErrorAction SilentlyContinue
}
exit $failed
