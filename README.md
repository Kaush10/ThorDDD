## Thor Dual-Deck Clamshell Launcher

A simple, automated script for turning the Ayn Thor into a dual-monitor handheld docked setup over USB.

It handles waking up the device while closed, overriding screen density and resolutions to prepare Thor bottom screen stream for secondary display, spawning a dedicated Windows Virtual Desktop (new Workspace), and launching two custom scrcpy instances (1440p top screen with low-latency controller input + dedicated bottom screen). When you're done, an automatic cleanup sequence puts the device back to sleep and restores your original screen settings.

### What it handles

- Zero-friction docking: Listens for the Thor over USB, wakes Android, and dismisses keyguard automatically.
- Dual-screen mirroring: Sets Display 4 to a custom $720 \times 1920$ bar resolution and launches both screens in fullscreen mode across your monitors.
- Clean audio & input: Streams uncompressed PCM audio via raw USB audio and isolates controller passthrough to prevent double-input bugs.
- Single-key cleanup: Pressing Q kills scrcpy, resets display densities, tears down the extra virtual desktop, and puts the Thor back into deep sleep.

## 🛠️ Quick Setup (Drag & Drop)

1. **Download scrcpy (64-bit):** Grab the `.zip` from [Genymobile Releases](https://github.com/Genymobile/scrcpy/releases).
2. **Download VirtualDesktop CLI:** Grab `VirtualDesktop11-24H2.exe` (or your Windows version equivalent) from [MScholtes GitHub Releases](https://github.com/MScholtes/VirtualDesktop/releases) and rename it to `VirtualDesktop.exe`.

### Folder Setup
1. Extract the **entire contents** of the scrcpy `.zip` directly into the `bin/` folder.
2. Drop `VirtualDesktop.exe` directly into the `bin/` folder.

That's it! Everything (`adb`, `scrcpy`, and `VirtualDesktop`) sits together in `bin/`. Run `LaunchThor.bat` to start.