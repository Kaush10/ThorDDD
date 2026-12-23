<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/hero-dark.svg">
    <img src="docs/hero-light.svg" width="960" alt="ThorDDD running both Ayn Thor screens on Windows over USB.">
  </picture>
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> &nbsp;·&nbsp; <a href="#how-it-works">How it works</a> &nbsp;·&nbsp; <a href="#development">Development</a> &nbsp;·&nbsp; <a href="https://kaushrajesh.com/projects/thorddd/">Project page</a>
</p>

Plug in your Ayn Thor over USB and click **Start Dual-Screen**. ThorDDD places the top screen and the horizontal landscape bottom screen on their own Windows monitors. If you have one monitor, both screens open side by side.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/ready-dark.png">
    <img src="docs/screenshots/ready-light.png" width="820" alt="The Companion shows the connected Thor, both monitor assignments, Start Dual-Screen, auto-dock and the quality preset.">
  </picture>
</p>
<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/docked-dark.png">
    <img src="docs/screenshots/docked-light.png" width="406" alt="An active dual-screen session with the timer, both streams and End Session.">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/preferences-dark.png">
    <img src="docs/screenshots/preferences-light.png" width="406" alt="Display preferences with stacked monitors, Swap Screens and lower display settings.">
  </picture>
</p>

The standalone Electron app follows your Windows theme, or you can pick Light or Dark in **Preferences** under **General**. All screenshots are from the app’s demo mode.

## Quick start

Requires a Windows x64 PC, a USB data cable, and an Ayn Thor. Bundled Windows tools (`adb.exe`, `scrcpy.exe`, and `VirtualDesktop11-24H2.exe`) live in [`bin/`](bin/).

Install Git and Node.js 22.12 or newer with npm. Run these commands once in PowerShell:

```powershell
git clone https://github.com/Kaush10/ThorDDD.git
cd ThorDDD
npm --prefix app ci
npm --prefix app run build
```

If you previously used `ThorDock.bat`, copy your old [`config/settings.txt`](config/settings.txt) into place before the first launch. ThorDDD imports supported display, bitrate, and audio settings once.

Launch ThorDDD from the repository root. The first line clears an environment variable that some editors set for Electron:

```powershell
$env:ELECTRON_RUN_AS_NODE = $null
.\app\node_modules\.bin\electron.cmd .\app
```

1. On the Ayn Thor, open **Settings**, then **About handheld**, and tap **Build number** seven times. Turn on **USB debugging** under **System** and **Developer options**.
2. Connect the Thor, unlock it, and approve the USB debugging prompt for your PC. Use a direct USB 3 port for 120 Hz.
3. Check the monitor assignments in **Companion**. If they are reversed, open **Preferences**, choose **Displays**, and click **Swap Screens**. To pick a monitor pair yourself, use **Arrangement** under **Preferences → Displays**.
4. Click **Start Dual-Screen**. Turn on **Auto-dock when plugged in** and leave ThorDDD in the system tray to start automatically next time.
5. Click **End Session** or press **Ctrl + Shift + Q** before unplugging. Closing the window keeps the app in the tray by default.

## Quality presets

Pick a quality preset before starting a session. If you see stutter, switch to **Balanced** first. Open **Preferences** and **Video & Audio** to customize bitrates, switch between H.264 and H.265, or disable controller passthrough.

| Preset | Refresh target | Top / bottom bitrate | Audio |
| --- | ---: | ---: | --- |
| **Balanced**<br><sub>Lower USB and CPU load for laptops.</sub> | 60 Hz | 48 / 24 Mbps | Opus |
| **Competitive 120Hz**<br><sub>Low-latency 120 Hz with lean bitrates.</sub> | 120 Hz | 64 / 32 Mbps | Raw PCM |
| **Maximum 99M (default)**<br><sub>Full ThorDock.bat bitrates and uncompressed audio.</sub> | 120 Hz | 99 / 48 Mbps | Raw PCM |

## How it works

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/architecture-dark.svg">
    <img src="docs/architecture-light.svg" width="960" alt="ADB connects the Thor over USB. The Electron app records recovery information and runs one scrcpy process for each screen.">
  </picture>
</p>

ThorDDD wakes the Ayn Thor over ADB, applies the lower screen size and density override so the secondary display renders cleanly as a horizontal landscape screen on Windows, and starts two scrcpy streams. The top stream carries audio and UHID controller input. By default, ThorDDD opens a dedicated Windows virtual desktop and falls back to your current desktop if the helper is unavailable.

When you end a session, ThorDDD closes both streams, returns to your original desktop, resets the lower display to its Android defaults, and puts the Thor to sleep.

If a session ends unexpectedly, reopen ThorDDD. It reads the session journal and cleans up the Windows side automatically. Reconnect the same Thor if it was unplugged, or run **Diagnostics** and **Restore Thor Display Defaults**.

## Development

The Electron main process ([`app/src/main/`](app/src/main/)) runs the docking engine ([`app/src/core/`](app/src/core/)). The React UI ([`app/src/renderer/`](app/src/renderer/)) communicates through the preload bridge ([`app/src/preload/`](app/src/preload/)). After editing code, run `npm --prefix app run build` and relaunch. Append `--demo-state=ready --demo-theme=dark` to test the UI without a connected Thor.

```powershell
npm --prefix app run typecheck
npm --prefix app test
npm --prefix app run test:desktop
python -m unittest tests/test_thordock.py -v
```

<details>
<summary><strong>Legacy command line (ThorDock.bat)</strong></summary>

[`ThorDock.bat`](ThorDock.bat) runs without Node.js and uses the tools in `bin/`. End any desktop app session and turn off auto-dock first. Edit [`config/settings.txt`](config/settings.txt), run `.\ThorDock.bat` from PowerShell, connect your Thor with USB debugging enabled, and press **Q** in the terminal to stop and restore defaults.

| Setting | Default | Purpose |
| --- | --- | --- |
| `BOTTOM_WIDTH` / `BOTTOM_HEIGHT` | 720 × 1920 | Lower display size in pixels |
| `BOTTOM_DENSITY` | 200 | Lower display density in dpi |
| `BOTTOM_WIN_Y` | 1080 | Vertical window offset in pixels, including negative offsets |
| `TOP_BITRATE` / `BOTTOM_BITRATE` | 99M / 48M | H.264 video bitrates |
| `AUDIO_CODEC` | raw | Audio on the top stream |
| `TOP_DISPLAY_ID` / `BOTTOM_DISPLAY_ID` | 0 / 4 | Android display IDs |
| `DEVICE_SERIAL` | Auto | Target one device when several are connected |
| `WAIT_TIMEOUT` | 0 | Seconds to wait for a device, or 0 to wait indefinitely |

`TOP_DISPLAY_ID`, `DEVICE_SERIAL` and `WAIT_TIMEOUT` apply only to the batch launcher.

</details>

## License

ThorDDD is [MIT licensed](LICENSE). Bundled tools and dependencies follow their own licenses in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md).
