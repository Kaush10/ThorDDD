# Third-party notices

The [MIT license](LICENSE) covers ThorDDD’s own code. The tools in [`bin/`](bin/) and the packages used to build and run the desktop app retain their own licenses and notices.

## Windows tools

The Windows files come from the [scrcpy 4.1 win64 release](https://github.com/Genymobile/scrcpy/releases/tag/v4.1) and [VirtualDesktop 1.20](https://github.com/MScholtes/VirtualDesktop/releases/tag/V1.20). The [scrcpy build scripts](https://github.com/Genymobile/scrcpy/tree/v4.1/app/deps) identify the dependency versions, source archives, checksums and build options.

### scrcpy 4.1

Copyright (C) 2018 Genymobile and (C) 2018-2026 Romain Vimont. [Apache License 2.0 and upstream notice](bin/LICENSE.txt).

The [scrcpy project](https://github.com/Genymobile/scrcpy/tree/v4.1) provides `scrcpy.exe`, `scrcpy-server`, `scrcpy.png`, `disconnected.png`, `scrcpy-noconsole.vbs` and `open_a_terminal_here.bat`.

### Android Debug Bridge

`adb.exe` (1.0.41, build 37.0.0-14910828), `AdbWinApi.dll` and `AdbWinUsbApi.dll` come from Google’s [Android SDK Platform-Tools 37.0.0 for Windows](https://developer.android.com/tools/releases/platform-tools), via [scrcpy’s Windows build](https://github.com/Genymobile/scrcpy/blob/v4.1/app/deps/adb_windows.sh).

The [ADB source notice](https://android.googlesource.com/platform/packages/modules/adb/+/refs/heads/main/NOTICE) credits the Android Open Source Project (2006-2009) under Apache 2.0. For the prebuilt Windows package, see the [Android SDK terms](https://developer.android.com/studio/terms) and the component notices in the original Platform-Tools archive.

### Streaming libraries

| Library | Windows files | Attribution and license |
| --- | --- | --- |
| [SDL 3.4.12](https://github.com/libsdl-org/SDL/tree/release-3.4.12) | `SDL3.dll` | Sam Lantinga and SDL contributors, zlib license |
| [FFmpeg 8.1.2](https://github.com/FFmpeg/FFmpeg/tree/n8.1.2) | `avcodec-62.dll`, `avformat-62.dll`, `avutil-60.dll`, `swresample-6.dll` | FFmpeg developers, [LGPL 2.1 or later](docs/licenses/LGPL-2.1.txt) for this build |
| [libusb 1.0.30](https://github.com/libusb/libusb/tree/v1.0.30) | `libusb-1.0.dll` | libusb contributors, [LGPL 2.1 or later](docs/licenses/LGPL-2.1.txt) |

FFmpeg’s [license depends on the build options](https://ffmpeg.org/legal.html). The [scrcpy build](https://github.com/Genymobile/scrcpy/blob/v4.1/app/deps/ffmpeg.sh) enables [dav1d 1.5.3](https://github.com/videolan/dav1d/tree/1.5.3) (BSD 2-Clause) and [zlib](https://zlib.net/zlib_license.html) (Jean-loup Gailly and Mark Adler). The upstream sources for the LGPL libraries are [FFmpeg 8.1.2](https://ffmpeg.org/releases/ffmpeg-8.1.2.tar.xz) and [libusb 1.0.30](https://github.com/libusb/libusb/archive/refs/tags/v1.0.30.tar.gz).

### VirtualDesktop 1.20

[`VirtualDesktop11-24H2.exe`](https://github.com/MScholtes/VirtualDesktop/tree/V1.20) manages the optional dedicated desktop in the app. The legacy launcher requires it. Copyright (c) 2017 Markus Scholtes, MIT.

## Desktop app

Versions below come from the [npm lockfile](https://github.com/Kaush10/ThorDDD/blob/main/app/package-lock.json).

- [Electron](https://github.com/electron/electron) 42.11.18, MIT. Copyright (c) Electron contributors and (c) 2013-2020 GitHub Inc. The Windows runtime includes `LICENSE` and `LICENSES.chromium.html` for Electron, Chromium and other components.
- [React and React DOM](https://github.com/facebook/react) 19.3.1 and Scheduler 0.28.0, MIT. Copyright (c) Meta Platforms, Inc. and affiliates.

The [development dependencies](https://github.com/Kaush10/ThorDDD/blob/main/app/package.json) include TypeScript (Apache 2.0), @resvg/resvg-js (MPL 2.0), esbuild, Vite, Vitest, Prettier and the Node.js and React type definitions (MIT). Individual package notices ship with the npm packages.

## License texts

### MIT · VirtualDesktop, Electron, React, React DOM and Scheduler

The following terms apply to the respective copyright notices above.

```text
Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### SDL · zlib license

```text
Copyright (C) 1997-2026 Sam Lantinga <slouken@libsdl.org>

This software is provided 'as-is', without any express or implied
warranty.  In no event will the authors be held liable for any damages
arising from the use of this software.

Permission is granted to anyone to use this software for any purpose,
including commercial applications, and to alter it and redistribute it
freely, subject to the following restrictions:

1. The origin of this software must not be misrepresented; you must not
   claim that you wrote the original software. If you use this software
   in a product, an acknowledgment in the product documentation would be
   appreciated but is not required.
2. Altered source versions must be plainly marked as such, and must not be
   misrepresented as being the original software.
3. This notice may not be removed or altered from any source distribution.
```

### dav1d · BSD 2-Clause

```text
Copyright © 2018-2025, VideoLAN and dav1d authors
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright notice, this
   list of conditions and the following disclaimer.

2. Redistributions in binary form must reproduce the above copyright notice,
   this list of conditions and the following disclaimer in the documentation
   and/or other materials provided with the distribution.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND
ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE FOR
ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```
