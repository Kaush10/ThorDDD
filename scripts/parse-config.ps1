$ErrorActionPreference = 'Stop'

$configPath = $env:THORDOCK_CONFIG_FILE

$bounds = @{
    'BOTTOM_WIDTH'   = 320, 3840
    'BOTTOM_HEIGHT'  = 320, 3840
    'BOTTOM_DENSITY' = 100, 640
    'BOTTOM_DISPLAY_ID' = 1, 64
    'TOP_DISPLAY_ID' = 0, [int]::MaxValue
    'BOTTOM_WIN_Y'   = -32767, 32767
    'WAIT_TIMEOUT'   = 0, [int]::MaxValue
}

$bitrateScale = @{ '' = 1; 'K' = 1000; 'M' = 1000000 }

$lines = @()
if ($configPath -and (Test-Path -LiteralPath $configPath)) {
    $lines = [System.IO.File]::ReadAllLines($configPath)
}
if ($env:THORDOCK_WAIT_TIMEOUT) {
    $lines += "WAIT_TIMEOUT=$env:THORDOCK_WAIT_TIMEOUT"
}
$lineNum = 0
foreach ($rawLine in $lines) {
    $lineNum++
    $line = $rawLine.Trim()
    if ($line.Length -eq 0 -or $line.StartsWith('#')) {
        continue
    }

    if ($line -match '^DEVICE_SERIAL\b' -and $line -notmatch '^DEVICE_SERIAL\s*=\s*(?!-)[a-z0-9._:@-]+(?<!:)$') {
        [Console]::Error.WriteLine("[ERROR] Invalid DEVICE_SERIAL. Refusing automatic device selection.")
        exit 1
    }

    $eqIdx = $line.IndexOf('=')
    if ($eqIdx -le 0) {
        [Console]::Error.WriteLine("[WARN] config/settings.txt line ${lineNum}: ignoring malformed entry.")
        continue
    }

    $key = $line.Substring(0, $eqIdx).Trim()
    $val = $line.Substring($eqIdx + 1).Trim()

    if (-not $bounds.ContainsKey($key) -and $key -notin 'TOP_BITRATE','BOTTOM_BITRATE','AUDIO_CODEC','DEVICE_SERIAL') {
        [Console]::Error.WriteLine("[WARN] config/settings.txt line ${lineNum}: ignoring unknown or disallowed setting '$key'.")
        continue
    }

    if ($val.Length -eq 0) {
        [Console]::Error.WriteLine("[WARN] config/settings.txt line ${lineNum}: empty value for '$key'; keeping default.")
        continue
    }

    $valid = $true
    if ($bounds.ContainsKey($key)) {
        $min, $max = $bounds[$key]
        $number = 0
        $style = if ($min -lt 0) { [Globalization.NumberStyles]::AllowLeadingSign } else { [Globalization.NumberStyles]::None }
        $valid = [int]::TryParse(
            $val, $style,
            [Globalization.CultureInfo]::InvariantCulture, [ref]$number
        ) -and $number -ge $min -and $number -le $max
        if (-not $valid) {
            [Console]::Error.WriteLine("[WARN] config/settings.txt line ${lineNum}: invalid value for '$key' (expected $min-$max); ignoring entry.")
            continue
        }
        $val = $number
    } elseif ($key -eq 'AUDIO_CODEC') {
        $val = $val.ToLowerInvariant()
        $valid = $val -in 'opus','aac','flac','raw'
    } elseif ($key -like '*_BITRATE') {
        $number = 0
        $valid = $val -match '^([1-9][0-9]*)([KM]?)$' -and
            [int]::TryParse($Matches[1], [ref]$number) -and
            [long]$number * $bitrateScale[$Matches[2]] -le [int]::MaxValue
    }
    if (-not $valid) {
        [Console]::Error.WriteLine("[WARN] config/settings.txt line ${lineNum}: invalid value for '$key'; keeping default.")
        continue
    }

    [Console]::Out.WriteLine("$key=$val")
}
