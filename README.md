<div align="center">

# ThorDDD

**Clamshell dual-display USB dock launcher for the Ayn Thor on Windows.**

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/hero-dark.svg">
  <img src="docs/hero-light.svg" width="860" alt="ThorDDD workflow: Ayn Thor connects over USB ADB, launches two fullscreen scrcpy streams on a new Windows Virtual Desktop, and cleanly tears down on pressing Q.">
</picture>

</div>

Plug in a closed Ayn Thor over USB and `ThorDock.bat` wakes it, configures Display 4 for a secondary monitor, opens a dedicated Windows Virtual Desktop, and launches two low-latency `scrcpy` streams (with raw PCM audio and UHID controller passthrough). Press **`Q`** when done to close everything, restore the Thor's display settings, and put it back to sleep.

## Setup

1. Download **scrcpy (64-bit Windows)** from [Genymobile/scrcpy](https://github.com/Genymobile/scrcpy/releases) and extract its files directly into `bin/`.
2. Download **`VirtualDesktop11-24H2.exe`** from [MScholtes/VirtualDesktop](https://github.com/MScholtes/VirtualDesktop/releases) and drop it into `bin/` *(keep the filename as `VirtualDesktop11-24H2.exe`, or update `VD` in `ThorDock.bat` to match your Windows build)*.
3. Run `ThorDock.bat` and connect the Ayn Thor over USB with USB debugging enabled.

## Configuration

Edit `config/settings.txt` to match your monitors and preferred bitrates:

| Key | Default | Role |
| --- | --- | --- |
| `BOTTOM_WIDTH` / `BOTTOM_HEIGHT` | `720` × `1920` | Resolution override applied to Android Display 4 |
| `BOTTOM_DENSITY` | `200` | DPI density override for Display 4 |
| `TOP_BITRATE` / `BOTTOM_BITRATE` | `99M` / `48M` | H.264 video bitrates for top and bottom streams |
| `AUDIO_CODEC` | `raw` | Uncompressed USB audio stream on the top window |
| `BOTTOM_WIN_Y` | `1080` | Vertical screen offset for placing the bottom window (supports negative values) |
| `TOP_DISPLAY_ID` / `BOTTOM_DISPLAY_ID` | `0` / `4` | Optional Android display IDs if secondary display indices shift |
| `DEVICE_SERIAL` | *(auto)* | Optional ADB serial to target when multiple Android devices are connected |
| `WAIT_TIMEOUT` | `0` | Optional device-wait timeout in seconds (`0` waits indefinitely) |

## Testing (Mocked / Dry-Run)

Run the isolated mocked verification suite on Windows (compiles temporary stub executables in a temp sandbox without touching `bin/`, real displays, or live devices):

```powershell
python -m unittest tests/test_thordock.py -v
```

