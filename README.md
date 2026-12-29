# ThorDDD

[Landing page](https://kaushrajesh.com/ThorDDD/) · [Quick start](#quick-start) · [Stop or recover](#stop-or-recover) · [Development](#development)

ThorDDD is a Windows app that puts both screens of an AYN Thor on your monitors over one USB cable. Click **Start Dual-Screen** and each opens where you placed it.

![ThorDDD display canvas in demo mode showing a vertical two-monitor layout with lower display set to Auto (4).](https://raw.githubusercontent.com/Kaush10/kaush10.github.io/08e192278a3284b0932971fbfeda0d18bb0bfbf8/src/content/projects/thorddd/canvas.webp)

This is demo mode, showing two monitors stacked vertically. By default, ThorDDD opens its own Windows virtual desktop and routes sound and controller input through the top screen. On a single monitor, both screens open side by side.

## Quick start

Requires a Windows x64 PC, a USB data cable, an AYN Thor, Git, and Node.js 22.12 or newer. Bundled tools live in `bin/`.

```powershell
git clone https://github.com/Kaush10/ThorDDD.git
cd ThorDDD
npm --prefix app ci
npm --prefix app run build
```

Launch from the repository root:

```powershell
$env:ELECTRON_RUN_AS_NODE = $null
.\app\node_modules\.bin\electron.cmd .\app
```

1. On the AYN Thor, open **Settings**, then **About handheld**, and tap **Build number** seven times. Turn on **USB debugging** under **System** and **Developer options**.
2. Connect the Thor, unlock it, and approve the USB debugging prompt for this PC. Use a direct USB 3 port for 120 Hz.
3. Check the monitor assignments in **Companion**. Open **Preferences**, then **Displays**, to click **Swap Screens** or pick your monitor layout.
4. Pick a preset (**Maximum 99M** targets 120 Hz by default; switch to **Balanced** at 60 Hz if the picture stutters) and click **Start Dual-Screen**.
5. Click **End Session** or press **Ctrl + Shift + Q** before unplugging. Turn on **Auto-dock when plugged in** and leave ThorDDD in the tray to start automatically next time. Closing the window keeps the app in the system tray by default.

## Stop or recover

Ending a session closes both streams, resets the lower display, and puts the Thor to sleep. After a crash, plug the same AYN Thor back in and reopen ThorDDD so it resets the lower screen. For a manual reset, open **Diagnostics** and click **Restore Thor Display Defaults**. If a session is running, click **Restore Now** to end it and reset the display.

## Development

After editing code, run `npm --prefix app run build` and relaunch. Pass `--demo-state=ready --demo-theme=dark` to inspect the UI without a connected handheld.

```powershell
npm --prefix app run typecheck
npm --prefix app test
npm --prefix app run test:desktop
python -m unittest tests/test_thordock.py -v
```

## License

ThorDDD is [MIT licensed](LICENSE). Bundled tools and dependencies follow their own licenses in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
