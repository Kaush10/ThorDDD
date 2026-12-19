@echo off
setlocal DisableDelayedExpansion
set "ERRORLEVEL="

set "ROOT_DIR=%~dp0"
set "ADB_PATH=%ROOT_DIR%bin\adb.exe"
set "SCRCPY=%ROOT_DIR%bin\scrcpy.exe"
set "VD=%ROOT_DIR%bin\VirtualDesktop11-24H2.exe"
set "CONFIG_FILE=%ROOT_DIR%config\settings.txt"
set "PARSE_SCRIPT=%ROOT_DIR%scripts\parse-config.ps1"
set "LAUNCH_SCRIPT=%ROOT_DIR%scripts\launch-scrcpy.ps1"
set "WATCHDOG_SCRIPT=%ROOT_DIR%scripts\cleanup-watchdog.ps1"

set "PS_EXE=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if not exist "%PS_EXE%" set "PS_EXE=powershell.exe"

:: Default fallback variables
set "BOTTOM_WIDTH=720"
set "BOTTOM_HEIGHT=1920"
set "BOTTOM_DENSITY=200"
set "TOP_BITRATE=99M"
set "BOTTOM_BITRATE=48M"
set "AUDIO_CODEC=raw"
set "BOTTOM_WIN_Y=1080"
set "TOP_DISPLAY_ID=0"
set "BOTTOM_DISPLAY_ID=4"
set "DEVICE_SERIAL="
set "WAIT_TIMEOUT=0"

:: Session state
set "EXIT_CODE=0"
set "CLEANUP_FAILED=0"
set "CLEANUP_DONE=0"
set "ANDROID_MODIFIED=0"
set "VD_CREATED=0"
set "ORIG_VD=0"
set "THOR_VD_NAME=ThorDock_%RANDOM%_%RANDOM%"
set "ACTIVE_SERIAL="
set "TOP_PID="
set "BOTTOM_PID="
set "SESSION_ID=%RANDOM%_%RANDOM%"
set "STATE_FILE=%TEMP%\thordock_state_%SESSION_ID%.cfg"
set "DONE_FILE=%TEMP%\thordock_state_%SESSION_ID%.done"
set "ADB_TMP=%TEMP%\thordock_adb_%SESSION_ID%.tmp"
set "PS_TMP=%TEMP%\thordock_ps_%SESSION_ID%.tmp"

:: Load and validate user settings
if exist "%CONFIG_FILE%" (
    if exist "%PARSE_SCRIPT%" (
        set "THORDOCK_CONFIG_FILE=%CONFIG_FILE%"
        "%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%PARSE_SCRIPT%" > "%PS_TMP%"
        for /f "usebackq tokens=1,* delims==" %%A in ("%PS_TMP%") do (
            set "%%A=%%B"
        )
    ) else (
        call :LOAD_CONFIG_FALLBACK
    )
)

:: Optional environment timeout override (digits only)
if defined THORDOCK_WAIT_TIMEOUT (
    echo(%THORDOCK_WAIT_TIMEOUT%| findstr /R "^[0-9][0-9]*$" >nul 2>&1
    if not errorlevel 1 set "WAIT_TIMEOUT=%THORDOCK_WAIT_TIMEOUT%"
)

:: Pre-flight checks for required binaries (fail fast before touching device or VD)
if not exist "%ADB_PATH%" (
    echo [ERROR] Required binary not found: "%ADB_PATH%"
    set "EXIT_CODE=1"
    goto FINISH
)
if not exist "%SCRCPY%" (
    echo [ERROR] Required binary not found: "%SCRCPY%"
    set "EXIT_CODE=1"
    goto FINISH
)
if not exist "%VD%" (
    echo [ERROR] Required binary not found: "%VD%"
    set "EXIT_CODE=1"
    goto FINISH
)

title Thor Clamshell Listener

echo ============================================================
echo           THOR CLAMSHELL LISTENER ACTIVE
echo ============================================================

set "WAIT_ELAPSED=0"
set "LAST_WAIT_STATUS="

:WAIT_FOR_DEVICE
call :PROBE_ADB
if defined ACTIVE_SERIAL goto DEVICE_READY

if not "%ADB_STATUS%"=="%LAST_WAIT_STATUS%" (
    setlocal EnableDelayedExpansion
    echo !ADB_STATUS_MSG!
    endlocal
    set "LAST_WAIT_STATUS=%ADB_STATUS%"
)

if %WAIT_TIMEOUT% gtr 0 (
    if %WAIT_ELAPSED% geq %WAIT_TIMEOUT% (
        echo [ERROR] Timed out after %WAIT_TIMEOUT%s waiting for ADB device ^(%ADB_STATUS%^).
        set "EXIT_CODE=1"
        goto FINISH
    )
)

if "%THORDOCK_FAST_TIMING%"=="1" (
    set /a WAIT_ELAPSED+=1
    call :SLEEP_MS 200
) else (
    set /a WAIT_ELAPSED+=2
    call :SLEEP 2
)
goto WAIT_FOR_DEVICE

:DEVICE_READY
echo Device detected ^(%ACTIVE_SERIAL%^)!

:: Write initial session state and launch detached cleanup watchdog for Ctrl+C / window-close safety
call :WRITE_STATE
if exist "%WATCHDOG_SCRIPT%" (
    set "THORDOCK_STATE_FILE=%STATE_FILE%"
    set "THORDOCK_DONE_FILE=%DONE_FILE%"
    "%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%WATCHDOG_SCRIPT%" -Spawn >nul 2>&1
)

echo Running pre-flight state reset...
"%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell wm size reset -d %BOTTOM_DISPLAY_ID% >nul 2>&1
"%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell wm density reset -d %BOTTOM_DISPLAY_ID% >nul 2>&1
"%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell settings put global stay_on_while_plugged_in 0 >nul 2>&1

echo Waking Android and unlocking...
"%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell settings put global stay_on_while_plugged_in 7 >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Failed to configure stay-awake on device %ACTIVE_SERIAL%. Device may have disconnected.
    set "EXIT_CODE=1"
    goto CLEANUP
)
set "ANDROID_MODIFIED=1"
call :WRITE_STATE

"%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell input keyevent 224 >nul 2>&1
"%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell wm dismiss-keyguard >nul 2>&1

call :SLEEP 1

echo Applying resolution ^(%BOTTOM_WIDTH%x%BOTTOM_HEIGHT%^) ^& density ^(%BOTTOM_DENSITY%^) to Display %BOTTOM_DISPLAY_ID%...
set "DISPLAY_CONFIGURED=0"
set "DISPLAY_ATTEMPT=0"

:APPLY_DISPLAY_LOOP
set /a DISPLAY_ATTEMPT+=1
"%ADB_PATH%" -s "%ACTIVE_SERIAL%" get-state >nul 2>&1
if errorlevel 1 goto APPLY_DISPLAY_RETRY

"%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell wm size reset -d %BOTTOM_DISPLAY_ID% >nul 2>&1
"%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell wm density reset -d %BOTTOM_DISPLAY_ID% >nul 2>&1
"%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell wm size %BOTTOM_WIDTH%x%BOTTOM_HEIGHT% -d %BOTTOM_DISPLAY_ID%
if errorlevel 1 goto APPLY_DISPLAY_RETRY

"%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell wm density %BOTTOM_DENSITY% -d %BOTTOM_DISPLAY_ID%
if errorlevel 1 goto APPLY_DISPLAY_RETRY

set "DISPLAY_CONFIGURED=1"
goto DISPLAY_READY

:APPLY_DISPLAY_RETRY
if %DISPLAY_ATTEMPT% lss 5 (
    echo [WARN] Display %BOTTOM_DISPLAY_ID% not ready yet ^(attempt %DISPLAY_ATTEMPT%/5^); retrying...
    if "%THORDOCK_FAST_TIMING%"=="1" (
        call :SLEEP_MS 150
    ) else (
        call :SLEEP 1
    )
    goto APPLY_DISPLAY_LOOP
)

echo [ERROR] Failed to configure Android Display %BOTTOM_DISPLAY_ID% after %DISPLAY_ATTEMPT% attempts.
echo [ERROR] Verify USB connection or set BOTTOM_DISPLAY_ID in config\settings.txt.
set "EXIT_CODE=1"
goto CLEANUP

:DISPLAY_READY
echo Spawning and switching to Virtual Desktop...
"%VD%" /GetCurrentDesktop >nul 2>&1
set "ORIG_VD=%ERRORLEVEL%"
if %ORIG_VD% lss 0 set "ORIG_VD=0"

"%VD%" /New /Name:"%THOR_VD_NAME%" /Switch
set "VD_RC=%ERRORLEVEL%"
if %VD_RC% lss 0 (
    echo [ERROR] Failed to create Virtual Desktop ^(exit code %VD_RC%^). Rolling back...
    set "EXIT_CODE=1"
    goto CLEANUP
)
set "VD_CREATED=1"
call :WRITE_STATE

call :SLEEP 1

echo Launching Thor Top Screen...
set "THORDOCK_SCRCPY=%SCRCPY%"
set "THORDOCK_ADB_PATH=%ADB_PATH%"
set "THORDOCK_LAUNCH_SCRIPT=%LAUNCH_SCRIPT%"
set "THORDOCK_ACTIVE_SERIAL=%ACTIVE_SERIAL%"
set "THORDOCK_DISPLAY_ID=%TOP_DISPLAY_ID%"
set "THORDOCK_WIN_TITLE=Thor Top Screen"
set "THORDOCK_ENABLE_GAMEPAD=1"
set "THORDOCK_WIN_Y=0"
set "THORDOCK_BITRATE=%TOP_BITRATE%"
set "THORDOCK_AUDIO_CODEC=%AUDIO_CODEC%"
set "THORDOCK_NO_AUDIO=0"

"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%LAUNCH_SCRIPT%" > "%PS_TMP%"
for /f "usebackq delims=" %%P in ("%PS_TMP%") do set "TOP_PID=%%P"
if not defined TOP_PID (
    echo [ERROR] Failed to launch Top screen scrcpy. Rolling back...
    set "EXIT_CODE=1"
    goto CLEANUP
)
call :WRITE_STATE

call :SLEEP 1
call :IS_PID_ALIVE "%TOP_PID%"
if errorlevel 1 (
    echo [ERROR] Top screen scrcpy ^(PID %TOP_PID%^) exited prematurely. Rolling back...
    set "EXIT_CODE=1"
    goto CLEANUP
)

echo Launching Thor Bottom Screen...
set "THORDOCK_DISPLAY_ID=%BOTTOM_DISPLAY_ID%"
set "THORDOCK_WIN_TITLE=Thor Bottom Screen"
set "THORDOCK_ENABLE_GAMEPAD=0"
set "THORDOCK_WIN_Y=%BOTTOM_WIN_Y%"
set "THORDOCK_BITRATE=%BOTTOM_BITRATE%"
set "THORDOCK_NO_AUDIO=1"

"%PS_EXE%" -NoProfile -ExecutionPolicy Bypass -File "%LAUNCH_SCRIPT%" > "%PS_TMP%"
for /f "usebackq delims=" %%P in ("%PS_TMP%") do set "BOTTOM_PID=%%P"
if not defined BOTTOM_PID (
    echo [ERROR] Failed to launch Bottom screen scrcpy. Rolling back...
    set "EXIT_CODE=1"
    goto CLEANUP
)
call :WRITE_STATE

if "%THORDOCK_FAST_TIMING%"=="1" (
    call :SLEEP_MS 350
) else (
    call :SLEEP 3
)

:: Verify BOTH streams stayed alive after startup
call :IS_PID_ALIVE "%TOP_PID%"
if errorlevel 1 (
    echo [ERROR] Top screen scrcpy ^(PID %TOP_PID%^) crashed during startup. Rolling back...
    set "EXIT_CODE=1"
    goto CLEANUP
)
call :IS_PID_ALIVE "%BOTTOM_PID%"
if errorlevel 1 (
    echo [ERROR] Bottom screen scrcpy ^(PID %BOTTOM_PID%^) crashed during startup. Rolling back...
    set "EXIT_CODE=1"
    goto CLEANUP
)

echo Refreshing Thor controller input state...
"%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell input keyevent 224 >nul 2>&1

echo ============================================================
echo              THOR DUAL-SCREEN ACTIVE SESSION
echo ============================================================
echo [Q] Press 'Q' in this terminal to kill session ^& cleanup.
echo ============================================================

set "CHOICE_DELAY=2"
if "%THORDOCK_FAST_TIMING%"=="1" set "CHOICE_DELAY=1"

:MONITOR_LOOP
call :IS_PID_ALIVE "%TOP_PID%"
if errorlevel 1 (
    echo Top screen scrcpy closed. Ending session...
    goto CLEANUP
)
call :IS_PID_ALIVE "%BOTTOM_PID%"
if errorlevel 1 (
    echo Bottom screen scrcpy closed. Ending session...
    goto CLEANUP
)

choice /C QC /N /T %CHOICE_DELAY% /D C >nul 2>&1
set "CHOICE_RC=%ERRORLEVEL%"
if %CHOICE_RC% equ 1 goto CLEANUP
if %CHOICE_RC% equ 0 goto CLEANUP

goto MONITOR_LOOP

:CLEANUP
if "%CLEANUP_DONE%"=="1" goto FINISH
set "CLEANUP_DONE=1"

echo.
echo Session ending. Cleaning up and powering off Thor displays...

if defined TOP_PID taskkill /PID %TOP_PID% /T /F >nul 2>&1
if defined BOTTOM_PID taskkill /PID %BOTTOM_PID% /T /F >nul 2>&1

if "%ANDROID_MODIFIED%"=="1" (
    if defined ACTIVE_SERIAL (
        "%ADB_PATH%" -s "%ACTIVE_SERIAL%" get-state >nul 2>&1
        if errorlevel 1 (
            echo [WARN] Device %ACTIVE_SERIAL% is disconnected; Android display/stay-awake settings will reset on next connect.
        ) else (
            "%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell wm size reset -d %BOTTOM_DISPLAY_ID% >nul 2>&1
            if errorlevel 1 set "CLEANUP_FAILED=1"
            "%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell wm density reset -d %BOTTOM_DISPLAY_ID% >nul 2>&1
            if errorlevel 1 set "CLEANUP_FAILED=1"
            "%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell settings put global stay_on_while_plugged_in 0 >nul 2>&1
            if errorlevel 1 set "CLEANUP_FAILED=1"
            "%ADB_PATH%" -s "%ACTIVE_SERIAL%" shell input keyevent 223 >nul 2>&1
            if errorlevel 1 set "CLEANUP_FAILED=1"
        )
    )
)

if "%VD_CREATED%"=="1" call :CLEANUP_VD

:: Signal cleanup watchdog that teardown completed cleanly
if defined DONE_FILE (
    echo done> "%DONE_FILE%" 2>nul
)

if "%CLEANUP_FAILED%"=="1" (
    if "%EXIT_CODE%"=="0" set "EXIT_CODE=1"
    echo [WARN] Session ended with cleanup warnings.
) else (
    if "%EXIT_CODE%"=="0" echo System restored cleanly!
)

if not "%THORDOCK_FAST_TIMING%"=="1" call :SLEEP 2

:FINISH
if exist "%ADB_TMP%" del /f /q "%ADB_TMP%" >nul 2>&1
if exist "%PS_TMP%" del /f /q "%PS_TMP%" >nul 2>&1
endlocal & exit /b %EXIT_CODE%

:: ============================================================
:: SUBROUTINES
:: ============================================================

:CLEANUP_VD
"%VD%" /Remove:"%THOR_VD_NAME%" >nul 2>&1
set "VD_RM_RC=%ERRORLEVEL%"
call :CHECK_VD_REMOVE
"%VD%" /Switch:%ORIG_VD% >nul 2>&1
set "VD_SW_RC=%ERRORLEVEL%"
call :CHECK_VD_SWITCH
goto :eof

:CHECK_VD_REMOVE
if %VD_RM_RC% lss 0 (
    echo [WARN] Failed to remove Virtual Desktop "%THOR_VD_NAME%" ^(exit code %VD_RM_RC%^).
    set "CLEANUP_FAILED=1"
)
goto :eof

:CHECK_VD_SWITCH
if %VD_SW_RC% geq 0 goto :eof
if not "%ORIG_VD%"=="0" (
    "%VD%" /Switch:0 >nul 2>&1
    goto :CHECK_VD_SWITCH_FALLBACK
)
echo [WARN] Failed to restore Virtual Desktop %ORIG_VD% ^(exit code %VD_SW_RC%^).
set "CLEANUP_FAILED=1"
goto :eof

:CHECK_VD_SWITCH_FALLBACK
set "VD_SW_RC=%ERRORLEVEL%"
if %VD_SW_RC% lss 0 (
    echo [WARN] Failed to restore Virtual Desktop %ORIG_VD% or fallback 0 ^(exit code %VD_SW_RC%^).
    set "CLEANUP_FAILED=1"
)
goto :eof

:PROBE_ADB
set "ACTIVE_SERIAL="
set "ADB_STATUS=none"
set "ADB_STATUS_MSG=Waiting for Ayn Thor connection over USB..."
set "ONLINE_COUNT=0"
set "UNAUTH_COUNT=0"
set "OFFLINE_COUNT=0"
set "FIRST_ONLINE="
set "ONLINE_LIST="
set "TARGET_STATE="

"%ADB_PATH%" devices > "%ADB_TMP%" 2>nul
if errorlevel 1 (
    set "ADB_STATUS=adb_error"
    set "ADB_STATUS_MSG=[WARN] Failed to query ADB devices. Retrying..."
    goto :eof
)

setlocal EnableDelayedExpansion
set "O_CNT=0"
set "U_CNT=0"
set "F_CNT=0"
set "FIRST_SER="
set "SER_LIST="
set "T_STATE="

for /f "usebackq tokens=1,2" %%A in ("!ADB_TMP!") do (
    if /i not "%%A"=="List" (
        if not "%%B"=="" (
            if defined DEVICE_SERIAL (
                if "%%A"=="!DEVICE_SERIAL!" set "T_STATE=%%B"
            )
            if /i "%%B"=="device" (
                set /a O_CNT+=1
                if not defined FIRST_SER set "FIRST_SER=%%A"
                if defined SER_LIST (
                    set "SER_LIST=!SER_LIST!, %%A"
                ) else (
                    set "SER_LIST=%%A"
                )
            ) else if /i "%%B"=="unauthorized" (
                set /a U_CNT+=1
            ) else if /i "%%B"=="offline" (
                set /a F_CNT+=1
            )
        )
    )
)

endlocal & (
    set "ONLINE_COUNT=%O_CNT%"
    set "UNAUTH_COUNT=%U_CNT%"
    set "OFFLINE_COUNT=%F_CNT%"
    set "FIRST_ONLINE=%FIRST_SER%"
    set "ONLINE_LIST=%SER_LIST%"
    set "TARGET_STATE=%T_STATE%"
)

if defined DEVICE_SERIAL (
    if /i "%TARGET_STATE%"=="device" (
        set "ACTIVE_SERIAL=%DEVICE_SERIAL%"
        set "ADB_STATUS=ready"
        goto :eof
    )
    if /i "%TARGET_STATE%"=="unauthorized" (
        set "ADB_STATUS=unauthorized"
        set "ADB_STATUS_MSG=[WARN] Device %DEVICE_SERIAL% is unauthorized. Unlock the device and accept the USB debugging prompt."
        goto :eof
    )
    if /i "%TARGET_STATE%"=="offline" (
        set "ADB_STATUS=offline"
        set "ADB_STATUS_MSG=[WARN] Device %DEVICE_SERIAL% is offline. Waiting for reconnect..."
        goto :eof
    )
    set "ADB_STATUS=waiting_serial"
    set "ADB_STATUS_MSG=Waiting for configured device %DEVICE_SERIAL% over USB..."
    goto :eof
)

if %ONLINE_COUNT% equ 1 (
    set "ACTIVE_SERIAL=%FIRST_ONLINE%"
    set "ADB_STATUS=ready"
    goto :eof
)
if %ONLINE_COUNT% gtr 1 (
    set "ADB_STATUS=multiple_devices"
    set "ADB_STATUS_MSG=[ERROR] Multiple ADB devices detected (%ONLINE_LIST%). Disconnect extra devices or set DEVICE_SERIAL in config\settings.txt."
    goto :eof
)
if %UNAUTH_COUNT% gtr 0 (
    set "ADB_STATUS=unauthorized"
    set "ADB_STATUS_MSG=[WARN] Device detected but unauthorized. Unlock your Ayn Thor and accept the USB debugging prompt."
    goto :eof
)
if %OFFLINE_COUNT% gtr 0 (
    set "ADB_STATUS=offline"
    set "ADB_STATUS_MSG=[WARN] Device is offline. Waiting for ADB reconnect..."
    goto :eof
)
goto :eof

:WRITE_STATE
if not defined STATE_FILE goto :eof
setlocal EnableDelayedExpansion
(
    echo ADB_PATH=!ADB_PATH!
    echo VD_PATH=!VD!
    echo ACTIVE_SERIAL=!ACTIVE_SERIAL!
    echo BOTTOM_DISPLAY_ID=!BOTTOM_DISPLAY_ID!
    echo ANDROID_MODIFIED=!ANDROID_MODIFIED!
    echo VD_CREATED=!VD_CREATED!
    echo ORIG_VD=!ORIG_VD!
    echo THOR_VD_NAME=!THOR_VD_NAME!
    echo TOP_PID=!TOP_PID!
    echo BOTTOM_PID=!BOTTOM_PID!
) > "!STATE_FILE!"
endlocal
goto :eof

:IS_PID_ALIVE
if "%~1"=="" exit /b 1
for /f "tokens=2 delims=," %%P in ('tasklist /FI "PID eq %~1" /FO CSV /NH 2^>nul') do (
    if "%%~P"=="%~1" exit /b 0
)
exit /b 1

:SLEEP
if "%THORDOCK_FAST_TIMING%"=="1" (
    call :SLEEP_MS 150
    goto :eof
)
timeout /t %~1 /nobreak >nul 2>&1
if not errorlevel 1 goto :eof
set /a "_PING_N=%~1 + 1"
ping -n %_PING_N% 127.0.0.1 >nul 2>&1
goto :eof

:SLEEP_MS
"%PS_EXE%" -NoProfile -Command "Start-Sleep -Milliseconds %~1" >nul 2>&1
goto :eof

:LOAD_CONFIG_FALLBACK
for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%CONFIG_FILE%") do (
    if not "%%B"=="" set "%%A=%%B"
)
goto :eof
