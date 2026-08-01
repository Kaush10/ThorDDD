@echo off
set "ADB_PATH=%~dp0bin\adb.exe"
set "SCRCPY=%~dp0bin\scrcpy.exe"
set "VD=%~dp0bin\VirtualDesktop11-24H2.exe"

:: Default fallback variables
set BOTTOM_WIDTH=720
set BOTTOM_HEIGHT=1920
set BOTTOM_DENSITY=200
set TOP_BITRATE=99M
set BOTTOM_BITRATE=48M
set AUDIO_CODEC=raw
set BOTTOM_WIN_Y=1080

:: Load user settings
if exist "%~dp0config\settings.txt" (
    for /f "usebackq eol=# delims==" %%A in ("%~dp0config\settings.txt") do set "%%A"
)

title Thor Clamshell Listener

:WAIT_FOR_DEVICE
cls
echo ============================================================
echo           THOR CLAMSHELL LISTENER ACTIVE                    
echo ============================================================
echo Waiting for Ayn Thor connection over USB...

"%ADB_PATH%" get-state >nul 2>&1
if %errorlevel% neq 0 (
    timeout /t 2 /nobreak >nul
    goto WAIT_FOR_DEVICE
)

echo Device detected! Running pre-flight state reset...
"%ADB_PATH%" shell wm size reset -d 4 >nul 2>&1
"%ADB_PATH%" shell wm density reset -d 4 >nul 2>&1
"%ADB_PATH%" shell settings put global stay_on_while_plugged_in 0 >nul 2>&1

echo Waking Android and unlocking...

"%ADB_PATH%" shell settings put global stay_on_while_plugged_in 7 >nul 2>&1
"%ADB_PATH%" shell input keyevent 224 >nul 2>&1
"%ADB_PATH%" shell wm dismiss-keyguard >nul 2>&1

timeout /t 1 /nobreak >nul

echo Applying resolution (%BOTTOM_WIDTH%x%BOTTOM_HEIGHT%) ^& density (%BOTTOM_DENSITY%) to Display 4...
"%ADB_PATH%" shell wm size reset -d 4 >nul 2>&1
"%ADB_PATH%" shell wm density reset -d 4 >nul 2>&1
"%ADB_PATH%" shell wm size %BOTTOM_WIDTH%x%BOTTOM_HEIGHT% -d 4
"%ADB_PATH%" shell wm density %BOTTOM_DENSITY% -d 4

echo Spawning and switching to Virtual Desktop...
"%VD%" /new /s:LAST
timeout /t 1 /nobreak >nul

set ADB=

start "" "%SCRCPY%" ^
  --display-id=0 ^
  --window-title="Thor Top Screen" ^
  --stay-awake ^
  --gamepad=uhid ^
  --window-x=0 ^
  --window-y=0 ^
  --fullscreen ^
  --video-bit-rate=%TOP_BITRATE% ^
  --render-driver=direct3d ^
  --video-codec=h264 ^
  --video-codec-options=low-latency=1,priority=0,operating-rate=120,bitrate-mode=2,complexity=0,i-frame-interval=10,intra-refresh-period=60 ^
  --no-mipmaps ^
  --no-power-on ^
  --no-cleanup ^
  --audio-codec=%AUDIO_CODEC% ^
  --background-color=#000000

timeout /t 1 /nobreak >nul

echo Launching Thor Bottom Screen...
start "" "%SCRCPY%" ^
  --display-id=4 ^
  --window-title="Thor Bottom Screen" ^
  --stay-awake ^
  --window-x=0 ^
  --window-y=%BOTTOM_WIN_Y% ^
  --fullscreen ^
  --video-bit-rate=%BOTTOM_BITRATE% ^
  --render-driver=direct3d ^
  --video-codec=h264 ^
  --video-codec-options=low-latency=1,priority=0,operating-rate=120,bitrate-mode=2,complexity=0,i-frame-interval=10,intra-refresh-period=60 ^
  --no-mipmaps ^
  --no-power-on ^
  --no-cleanup ^
  --no-audio ^
  --background-color=#000000

timeout /t 3 /nobreak >nul

echo Refreshing Thor controller input state...
"%ADB_PATH%" shell input keyevent 224 >nul 2>&1

cls
echo ============================================================
echo              THOR DUAL-SCREEN ACTIVE SESSION                
echo ============================================================
echo [Q] Press 'Q' in this terminal to kill session ^& cleanup.
echo ============================================================

:MONITOR_LOOP
tasklist /FI "IMAGENAME eq scrcpy.exe" 2>NUL | find /I /N "scrcpy.exe">NUL
if "%ERRORLEVEL%"=="1" goto CLEANUP

choice /C QC /N /T 2 /D C >nul 2>&1
if %errorlevel% equ 1 goto CLEANUP

goto MONITOR_LOOP

:CLEANUP
echo.
echo Session ending. Cleaning up and powering off Thor displays...

taskkill /F /IM scrcpy.exe >nul 2>&1

:: Reset Display 4 overrides
"%ADB_PATH%" shell wm size reset -d 4 >nul 2>&1
"%ADB_PATH%" shell wm density reset -d 4 >nul 2>&1

:: CRITICAL: Reset global stay-awake setting back to default 0
"%ADB_PATH%" shell settings put global stay_on_while_plugged_in 0 >nul 2>&1

:: Force SurfaceFlinger to refresh display state
"%ADB_PATH%" shell input keyevent 223 >nul 2>&1

"%VD%" /r /s:0

echo System restored cleanly!
timeout /t 2 /nobreak >nul