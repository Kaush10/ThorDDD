$ErrorActionPreference = 'Stop'

$configPath = $env:THORDOCK_CONFIG_FILE
if ([string]::IsNullOrWhiteSpace($configPath) -or -not (Test-Path -LiteralPath $configPath)) {
    exit 0
}

$displayBounds = @{
    'BOTTOM_WIDTH'   = 320, 3840
    'BOTTOM_HEIGHT'  = 320, 3840
    'BOTTOM_DENSITY' = 100, 640
}

$validators = @{
    'TOP_BITRATE'       = '^[1-9][0-9]*[KMGkmg]?$'
    'BOTTOM_BITRATE'    = '^[1-9][0-9]*[KMGkmg]?$'
    'AUDIO_CODEC'       = '^[A-Za-z0-9_-]+$'
    'BOTTOM_WIN_Y'      = '^-?[0-9]+$'
    'TOP_DISPLAY_ID'    = '^[0-9]+$'
    'BOTTOM_DISPLAY_ID' = '^[0-9]+$'
    'DEVICE_SERIAL'     = '^[A-Za-z0-9._:@-]+$'
    'WAIT_TIMEOUT'      = '^[0-9]+$'
}

$lineNum = 0
foreach ($rawLine in [System.IO.File]::ReadLines($configPath)) {
    $lineNum++
    $line = $rawLine.Trim()
    if ($line.Length -eq 0 -or $line.StartsWith('#')) {
        continue
    }

    $eqIdx = $line.IndexOf('=')
    if ($eqIdx -le 0) {
        [Console]::Error.WriteLine("[WARN] config/settings.txt line ${lineNum}: ignoring malformed entry.")
        continue
    }

    $key = $line.Substring(0, $eqIdx).Trim()
    $val = $line.Substring($eqIdx + 1).Trim()

    if (-not $displayBounds.ContainsKey($key) -and -not $validators.ContainsKey($key)) {
        [Console]::Error.WriteLine("[WARN] config/settings.txt line ${lineNum}: ignoring unknown or disallowed setting '$key'.")
        continue
    }

    if ($val.Length -eq 0) {
        [Console]::Error.WriteLine("[WARN] config/settings.txt line ${lineNum}: empty value for '$key'; keeping default.")
        continue
    }

    if ($displayBounds.ContainsKey($key)) {
        $min, $max = $displayBounds[$key]
        $number = 0
        $valid = $val -match '^[1-9][0-9]*$' -and [int]::TryParse(
            $val, [Globalization.NumberStyles]::None,
            [Globalization.CultureInfo]::InvariantCulture, [ref]$number
        ) -and $number -ge $min -and $number -le $max
        if (-not $valid) {
            [Console]::Error.WriteLine("[WARN] config/settings.txt line ${lineNum}: invalid value for '$key' (expected $min-$max); ignoring entry.")
            continue
        }
    } elseif ($val -notmatch $validators[$key]) {
        [Console]::Error.WriteLine("[WARN] config/settings.txt line ${lineNum}: invalid value for '$key'; keeping default.")
        continue
    }

    [Console]::Out.WriteLine("$key=$val")
}
