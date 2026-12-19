$ErrorActionPreference = 'Stop'

$scrcpyExe = $env:THORDOCK_SCRCPY
if ([string]::IsNullOrWhiteSpace($scrcpyExe) -or -not (Test-Path -LiteralPath $scrcpyExe)) {
    [Console]::Error.WriteLine("[ERROR] scrcpy executable not found.")
    exit 1
}

$argsList = New-Object System.Collections.Generic.List[string]

if (-not [string]::IsNullOrWhiteSpace($env:THORDOCK_ACTIVE_SERIAL)) {
    $argsList.Add("--serial=$($env:THORDOCK_ACTIVE_SERIAL)")
}

$argsList.Add("--display-id=$($env:THORDOCK_DISPLAY_ID)")
$argsList.Add("--window-title=$($env:THORDOCK_WIN_TITLE)")
$argsList.Add("--stay-awake")

if ($env:THORDOCK_ENABLE_GAMEPAD -eq '1') {
    $argsList.Add("--gamepad=uhid")
}

$argsList.Add("--window-x=0")
$argsList.Add("--window-y=$($env:THORDOCK_WIN_Y)")
$argsList.Add("--fullscreen")
$argsList.Add("--video-bit-rate=$($env:THORDOCK_BITRATE)")
$argsList.Add("--render-driver=direct3d")
$argsList.Add("--video-codec=h264")
$argsList.Add("--video-codec-options=low-latency=1,priority=0,operating-rate=120,bitrate-mode=2,complexity=0,i-frame-interval=10,intra-refresh-period=60")
$argsList.Add("--no-mipmaps")
$argsList.Add("--no-power-on")
$argsList.Add("--no-cleanup")

if ($env:THORDOCK_NO_AUDIO -eq '1') {
    $argsList.Add("--no-audio")
} else {
    $argsList.Add("--audio-codec=$($env:THORDOCK_AUDIO_CODEC)")
}

$argsList.Add("--background-color=#000000")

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

[Console]::Out.WriteLine($proc.Id)
exit 0
