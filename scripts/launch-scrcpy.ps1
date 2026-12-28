$ErrorActionPreference = 'Stop'

$scrcpyExe = $env:THORDOCK_SCRCPY
if ([string]::IsNullOrWhiteSpace($scrcpyExe) -or -not (Test-Path -LiteralPath $scrcpyExe)) {
    [Console]::Error.WriteLine("[ERROR] scrcpy executable not found.")
    exit 1
}

$argsList = @(
    if (-not [string]::IsNullOrWhiteSpace($env:THORDOCK_ACTIVE_SERIAL)) {
        "--serial=$($env:THORDOCK_ACTIVE_SERIAL)"
    }
    "--display-id=$($env:THORDOCK_DISPLAY_ID)"
    "--window-title=$($env:THORDOCK_WIN_TITLE)"
    "--stay-awake"
    if ($env:THORDOCK_ENABLE_GAMEPAD -eq '1') {
        "--gamepad=uhid"
    }
    "--window-x=0"
    "--window-y=$($env:THORDOCK_WIN_Y)"
    "--fullscreen"
    "--video-bit-rate=$($env:THORDOCK_BITRATE)"
    "--render-driver=direct3d"
    "--video-codec=h264"
    "--video-codec-options=low-latency=1,priority=0,operating-rate=120,bitrate-mode=2,complexity=0,i-frame-interval=10,intra-refresh-period=60"
    "--no-mipmaps"
    "--no-power-on"
    "--no-cleanup"
    if ($env:THORDOCK_NO_AUDIO -eq '1') {
        "--no-audio"
    } else {
        "--audio-codec=$($env:THORDOCK_AUDIO_CODEC)"
    }
    "--background-color=#000000"
)

# Ensure scrcpy uses the same bundled adb binary
if (-not [string]::IsNullOrWhiteSpace($env:THORDOCK_ADB_PATH)) {
    $env:ADB = $env:THORDOCK_ADB_PATH
}

function Quote-Arg([string]$s) {
    if ([string]::IsNullOrEmpty($s)) { return '""' }
    if ($s -notmatch '[\s"]') { return $s }
    $escaped = [regex]::Replace($s, '(\\*)"', '$1$1\"')
    $escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
    return '"' + $escaped + '"'
}

# Quote arguments per Windows CommandLineToArgvW rules for CreateProcess passing
$quotedArgs = foreach ($a in $argsList) {
    Quote-Arg $a
}

$proc = Start-Process -FilePath $scrcpyExe -ArgumentList ($quotedArgs -join ' ') -WorkingDirectory (Split-Path -Parent $scrcpyExe) -PassThru
if ($null -eq $proc) {
    [Console]::Error.WriteLine("[ERROR] Failed to start scrcpy process.")
    exit 1
}

if ($env:THORDOCK_STATE_FILE -and $env:THORDOCK_STREAM) {
    try {
        # Record the identity here, before cmd has to read the PID from stdout.
        $stream = $env:THORDOCK_STREAM
        [IO.File]::AppendAllLines($env:THORDOCK_STATE_FILE, [string[]]@(
            "${stream}_STARTED=$($proc.StartTime.ToFileTimeUtc())"
            "${stream}_PID=$($proc.Id)"
        ))
    } catch {
        if (-not $proc.HasExited) { $proc.Kill() }
        exit 1
    }
}
[Console]::Out.WriteLine($proc.Id)
exit 0
