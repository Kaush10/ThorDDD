<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/hero-dark.svg">
  <img src="docs/hero-light.svg" width="960" alt="ThorDDD. Both Ayn Thor screens on Windows.">
</picture>

**ThorDDD is a one-click USB dock for the Ayn Thor on Windows.** Plug in your Thor and click **Start Dual-Screen**. The app puts each screen on its own monitor. If you only have one monitor, both screens open side by side.

[Quick start](#quick-start) · [How it works](#how-it-works) · [Development](#development) · [Project page](https://kaushrajesh.com/projects/thorddd/)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/ready-dark.png">
    <img src="docs/screenshots/ready-light.png" width="820" alt="The Companion shows the connected Thor, both monitor assignments, Start Dual-Screen, auto-dock and the quality preset.">
  </picture>
</p>

The standalone Electron app follows your Windows theme. You can also pick [Light](docs/screenshots/ready-light.png) or [Dark](docs/screenshots/ready-dark.png) in **Preferences → General**. Both themes draw on Apple’s Human Interface Guidelines.

<details>
<summary>See the display settings and an active session</summary>

**Preferences → Displays** lets you swap monitors and adjust the lower screen’s resolution and density.

<img src="docs/screenshots/preferences-light.png" width="820" alt="Display preferences with stacked monitors, Swap Screens and lower display settings.">

**Companion** shows both streams while you’re docked. All screenshots are from the app’s demo mode.

<img src="docs/screenshots/docked-dark.png" width="820" alt="An active dual-screen session with the timer, both streams and End Session.">

</details>

## Quick start

You’ll need a Windows x64 PC, a USB data cable and an Ayn Thor. The Windows tools are already in [`bin/`](bin/).

**Build from source.** Install Git and Node.js 22.12 or newer with npm. Open PowerShell and run these commands once.

```powershell
git clone https://github.com/Kaush10/ThorDDD.git
cd ThorDDD
npm --prefix app ci
npm --prefix app run build
```

If you used the batch launcher, put your old [`config/settings.txt`](config/settings.txt) in place before you first open the app. ThorDDD imports supported display, bitrate and audio settings once. Make later changes in **Preferences**.

**Launch ThorDDD** from the repository root. The first line clears a setting some editors use to run Electron as Node.js.

```powershell
$env:ELECTRON_RUN_AS_NODE = $null
.\app\node_modules\.bin\electron.cmd .\app
```

1. On the Thor, open **Settings → About handheld** and tap **Build number** seven times. Turn on **USB debugging** under **System → Developer options**.
2. Connect the Thor, unlock it and approve the USB debugging prompt for your PC. Use a direct USB 3 port for 120 Hz.
3. Check the monitor assignments in **Companion**. If they’re backwards, choose **Preferences → Displays → Swap Screens**.
4. Click **Start Dual-Screen**. To skip the click next time, turn on **Auto-dock when plugged in** and leave ThorDDD running in the tray.
5. Click **End Session** or press **Ctrl + Shift + Q** before unplugging. Closing the window leaves the app in the tray by default.

## Tune your setup

ThorDDD reads the live Windows monitor layout. If you stack two monitors, the top screen goes on the upper monitor. If you put them side by side, it goes on your primary display. You can also pick a pair under **Preferences → Displays → Arrangement**.

Choose a **Quality preset** before starting a session. If you see stutter, try **Balanced** first.

| Preset | Refresh target | Top / bottom bitrate | Audio |
| --- | ---: | ---: | --- |
| Balanced | 60 Hz | 48 / 24 Mbps | Opus |
| Competitive 120Hz | 120 Hz | 64 / 32 Mbps | Raw PCM |
| Maximum 99M (default) | 120 Hz | 99 / 48 Mbps | Raw PCM |

For a custom setup, open **Preferences → Video & Audio**. You can set each bitrate, switch between H.264 and H.265, or turn off controller passthrough.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture-dark.svg">
  <img src="docs/architecture-light.svg" width="960" alt="ADB connects the Thor over USB. The Electron app records recovery information and runs one scrcpy process for each screen.">
</picture>

ThorDDD uses ADB to wake the Thor and set the lower display’s size and density. It starts two scrcpy windows. The top stream handles audio and controller input. By default, the app opens a dedicated Windows virtual desktop. If the helper is unavailable, it uses your current desktop.

**When you stop**, ThorDDD closes both streams, returns you to your original desktop, resets the lower display to its Android defaults and puts the Thor to sleep.

**After a crash**, reopen ThorDDD. It reads the session journal and cleans up the Windows side automatically. If the Thor is unplugged, reconnect the same device so the app can finish restoring it. You can also use **Diagnostics → Restore Thor Display Defaults**.

## Development

The [Electron main process](app/src/main/) runs the [docking engine](app/src/core/). The [React interface](app/src/renderer/) talks to it through a [preload bridge](app/src/preload/).

When you change the code, run `npm --prefix app run build` and relaunch. To try the interface without a Thor, append `--demo-state=ready --demo-theme=dark` to the launch command.

### Testing

Run these from the repository root on Windows. None requires a connected Thor.

```powershell
npm --prefix app run typecheck
npm --prefix app test
npm --prefix app run test:desktop
python -m unittest tests/test_thordock.py -v
```

The desktop smoke test builds and opens Electron. The Python suite tests the legacy launcher with temporary mock executables compiled by the .NET Framework C# compiler.

<details>
<summary><strong>Legacy command line · ThorDock.bat</strong></summary>

The [batch launcher](ThorDock.bat) still runs without Node.js. It requires the virtual desktop helper in `bin/`. End any app session first and turn off auto-dock.

Edit [`config/settings.txt`](config/settings.txt), run `.\ThorDock.bat` from PowerShell and connect the Thor with USB debugging enabled. Press **Q** in that terminal to stop and clean up.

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

ThorDDD is [MIT licensed](LICENSE). The bundled tools and app dependencies have [their own licenses](THIRD_PARTY_NOTICES.md).
