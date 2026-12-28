import os
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
CSC_PATH = Path(r"C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe")
MOCK_SRC = REPO_ROOT / "tests" / "mock_tools" / "mock_bin.cs"


def _is_pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    res = subprocess.run(
        ["tasklist", "/FI", f"PID eq {pid}", "/NH"],
        capture_output=True,
        text=True,
        timeout=10,
    )
    return str(pid) in (res.stdout or "")


def _kill_pid_tree(pid: int) -> None:
    if pid <= 0:
        return
    subprocess.run(
        ["taskkill", "/PID", str(pid), "/T", "/F"],
        capture_output=True,
        text=True,
        timeout=10,
    )


class ThorDockTestBase(unittest.TestCase):
    _build_dir: Path = None
    _mock_exe: Path = None

    @classmethod
    def setUpClass(cls) -> None:
        if not CSC_PATH.exists():
            raise RuntimeError(f"C# compiler not found at {CSC_PATH}")
        cls._build_dir = Path(tempfile.mkdtemp(prefix="thordock_mock_build_"))
        cls._mock_exe = cls._build_dir / "mock_bin.exe"
        proc = subprocess.run(
            [
                str(CSC_PATH),
                "/nologo",
                "/optimize+",
                f"/out:{cls._mock_exe}",
                str(MOCK_SRC),
            ],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if proc.returncode != 0 or not cls._mock_exe.exists():
            raise RuntimeError(
                f"Failed to compile mock_bin.cs:\nSTDOUT:\n{proc.stdout}\nSTDERR:\n{proc.stderr}"
            )
        # Start-Process launches the stream separately. Give that mock no console.
        cls._stream_exe = cls._build_dir / "stream.exe"
        subprocess.run(
            [str(CSC_PATH), "/nologo", "/target:winexe", f"/out:{cls._stream_exe}", str(MOCK_SRC)],
            check=True, creationflags=subprocess.CREATE_NO_WINDOW, timeout=30,
        )

    @classmethod
    def tearDownClass(cls) -> None:
        if cls._build_dir and cls._build_dir.exists():
            shutil.rmtree(cls._build_dir, ignore_errors=True)

    def setUp(self) -> None:
        self._sandboxes = []
        self._spawned_procs = []

    def tearDown(self) -> None:
        for proc in self._spawned_procs:
            if proc.poll() is None:
                _kill_pid_tree(proc.pid)
                try:
                    proc.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    pass
            for stream in (proc.stdin, proc.stdout, proc.stderr):
                if stream is not None:
                    try:
                        stream.close()
                    except OSError:
                        pass
        for sb in self._sandboxes:
            mock_dir = sb["mock_dir"]
            for pid in self._read_recorded_pids(mock_dir):
                if _is_pid_alive(pid):
                    # A stale log can point outside this sandbox after PID reuse.
                    subprocess.run(
                        ["powershell.exe", "-NoProfile", "-Command",
                         f"$p = Get-Process -Id {pid} -ErrorAction SilentlyContinue; "
                         "if ($p.Path -eq $env:MOCK_STREAM) { $p.Kill(); $p.WaitForExit() }"],
                        env={**os.environ, "MOCK_STREAM": str(sb["bin_dir"] / "scrcpy.exe")},
                        creationflags=subprocess.CREATE_NO_WINDOW, timeout=10, check=True,
                    )
            time.sleep(0.05)
            shutil.rmtree(sb["root"], ignore_errors=True)

    def create_sandbox(
        self,
        *,
        settings_text: str = None,
        remove_settings: bool = False,
        scenario: dict = None,
        subdir_name: str = "ThorDockApp",
        include_adb: bool = True,
        include_scrcpy: bool = True,
        include_vd: bool = True,
    ) -> dict:
        root = Path(tempfile.mkdtemp(prefix="thordock_sb_"))
        app_dir = root / subdir_name
        bin_dir = app_dir / "bin"
        config_dir = app_dir / "config"
        mock_dir = root / "mock_state"
        bin_dir.mkdir(parents=True)
        config_dir.mkdir(parents=True)
        mock_dir.mkdir(parents=True)

        shutil.copy2(REPO_ROOT / "ThorDock.bat", app_dir / "ThorDock.bat")
        scripts_src = REPO_ROOT / "scripts"
        if scripts_src.is_dir():
            shutil.copytree(scripts_src, app_dir / "scripts")

        if include_adb:
            shutil.copy2(self._mock_exe, bin_dir / "adb.exe")
        if include_scrcpy:
            shutil.copy2(self._stream_exe, bin_dir / "scrcpy.exe")
        if include_vd:
            shutil.copy2(self._mock_exe, bin_dir / "VirtualDesktop11-24H2.exe")

        if not remove_settings:
            if settings_text is None:
                shutil.copy2(
                    REPO_ROOT / "config" / "settings.txt",
                    config_dir / "settings.txt",
                )
            else:
                (config_dir / "settings.txt").write_bytes(settings_text.encode("utf-8"))

        scenario_lines = []
        if scenario:
            for k, v in scenario.items():
                scenario_lines.append(f"{k}={v}")
        (mock_dir / "scenario.cfg").write_text("\n".join(scenario_lines), encoding="utf-8")

        sb = {
            "root": root,
            "app_dir": app_dir,
            "bin_dir": bin_dir,
            "config_dir": config_dir,
            "mock_dir": mock_dir,
            "bat": app_dir / "ThorDock.bat",
        }
        self._sandboxes.append(sb)
        return sb

    def build_env(self, sb: dict, extra_env: dict = None) -> dict:
        env = os.environ.copy()
        env["TEMP"] = str(sb["root"])
        env["THORDOCK_MOCK_DIR"] = str(sb["mock_dir"])
        env["THORDOCK_FAST_TIMING"] = "1"
        env["THORDOCK_WAIT_TIMEOUT"] = "2"
        if extra_env:
            for k, v in extra_env.items():
                if v is None:
                    env.pop(k, None)
                else:
                    env[k] = str(v)
        return env

    def run_bat(
        self,
        sb: dict,
        *,
        stdin_text: str = "Q\n",
        timeout: float = 12.0,
        extra_env: dict = None,
    ) -> dict:
        env = self.build_env(sb, extra_env=extra_env)
        # Use cmd /c call "..." so paths with &, (, ), and spaces work cleanly.
        bat_str = str(sb["bat"])
        cmd_line = f'cmd.exe /d /c call "{bat_str}"'
        proc = subprocess.Popen(
            cmd_line,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=str(sb["app_dir"]),
            env=env,
        )
        self._spawned_procs.append(proc)
        timed_out = False
        try:
            stdout, stderr = proc.communicate(input=stdin_text, timeout=timeout)
            rc = proc.returncode
        except subprocess.TimeoutExpired:
            timed_out = True
            _kill_pid_tree(proc.pid)
            proc.kill()
            try:
                stdout, stderr = proc.communicate(timeout=5)
            except subprocess.TimeoutExpired:
                stdout, stderr = "", ""
            rc = -999
        return {
            "returncode": rc,
            "stdout": stdout or "",
            "stderr": stderr or "",
            "timed_out": timed_out,
        }

    def read_events(self, sb: dict) -> list:
        log_path = sb["mock_dir"] / "events.log"
        if not log_path.exists():
            return []
        events = []
        for line in log_path.read_text(encoding="utf-8").splitlines():
            parts = line.split("\t")
            if len(parts) >= 4:
                events.append(
                    {
                        "ts": parts[0],
                        "tool": parts[1],
                        "pid": int(parts[2]),
                        "args": parts[3].split(" | ") if parts[3] else [],
                    }
                )
        return events

    def read_vd_state(self, sb: dict) -> dict:
        vd_path = sb["mock_dir"] / "vd_state.txt"
        if not vd_path.exists():
            return None
        lines = vd_path.read_text(encoding="utf-8").splitlines()
        return {
            "active": int(lines[0]) if lines else -1,
            "desktops": lines[1:],
        }

    def read_adb_state(self, sb: dict) -> dict:
        adb_path = sb["mock_dir"] / "adb_state.cfg"
        if not adb_path.exists():
            return {}
        data = {}
        for line in adb_path.read_text(encoding="utf-8").splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                data[k.strip()] = v.strip()
        return data

    def _read_recorded_pids(self, mock_dir: Path) -> list:
        pid_path = mock_dir / "pids.log"
        if not pid_path.exists():
            return []
        pids = []
        for line in pid_path.read_text(encoding="utf-8").splitlines():
            parts = line.split("\t")
            if parts and parts[0].isdigit():
                pids.append(int(parts[0]))
        return pids

    def assertNoLiveScrcpy(self, sb: dict, wait_s: float = 1.5) -> None:
        deadline = time.time() + wait_s
        while time.time() < deadline:
            alive = [p for p in self._read_recorded_pids(sb["mock_dir"]) if _is_pid_alive(p)]
            if not alive:
                return
            time.sleep(0.1)
        alive = [p for p in self._read_recorded_pids(sb["mock_dir"]) if _is_pid_alive(p)]
        self.assertEqual(alive, [], f"Stuck mock scrcpy PIDs still running: {alive}")


class ThorDockReliabilityTests(ThorDockTestBase):
    # --- A. Normal Happy Paths & Config Loading ---

    def test_01_normal_startup_loads_settings_and_q_teardown(self):
        settings = (
            "# Custom settings\n"
            "BOTTOM_WIDTH=1080\n"
            "BOTTOM_HEIGHT=2400\n"
            "BOTTOM_DENSITY=320\n"
            "TOP_BITRATE=80M\n"
            "BOTTOM_BITRATE=40M\n"
            "AUDIO_CODEC=opus\n"
            "BOTTOM_WIN_Y=1440\n"
        )
        sb = self.create_sandbox(settings_text=settings)
        res = self.run_bat(sb, stdin_text="Q\n", timeout=15)

        self.assertFalse(res["timed_out"], f"Timed out.\nSTDOUT:\n{res['stdout']}\nSTDERR:\n{res['stderr']}")
        self.assertEqual(res["returncode"], 0, f"Expected exit 0.\nSTDOUT:\n{res['stdout']}\nSTDERR:\n{res['stderr']}")

        events = self.read_events(sb)
        adb_args = [" ".join(e["args"]) for e in events if e["tool"] == "adb"]
        scrcpy_args = [" ".join(e["args"]) for e in events if e["tool"] == "scrcpy"]

        # Verify custom config values were ACTUALLY loaded (proves broken delims== bug!)
        self.assertTrue(
            any("wm size 1080x2400 -d 4" in a for a in adb_args),
            f"Custom BOTTOM_WIDTH/HEIGHT not applied! adb calls: {adb_args}",
        )
        self.assertTrue(
            any("wm density 320 -d 4" in a for a in adb_args),
            f"Custom BOTTOM_DENSITY not applied! adb calls: {adb_args}",
        )
        self.assertEqual(len(scrcpy_args), 2, f"Expected 2 scrcpy launches, got: {scrcpy_args}")
        self.assertTrue(any("--video-bit-rate=80M" in a and "--audio-codec=opus" in a for a in scrcpy_args), scrcpy_args)
        self.assertTrue(any("--video-bit-rate=40M" in a and "--window-y=1440" in a for a in scrcpy_args), scrcpy_args)

        # Verify teardown state
        adb_state = self.read_adb_state(sb)
        self.assertEqual(adb_state.get("stay_on"), "0")
        self.assertEqual(adb_state.get("display_4_size"), "reset")
        self.assertEqual(adb_state.get("display_4_density"), "reset")
        self.assertEqual(adb_state.get("slept"), "1")

        vd_state = self.read_vd_state(sb)
        self.assertEqual(vd_state, {"active": 0, "desktops": ["Desktop 1"]})
        self.assertNoLiveScrcpy(sb)

    def test_02_missing_settings_file_uses_defaults(self):
        sb = self.create_sandbox(remove_settings=True)
        res = self.run_bat(sb, stdin_text="Q\n", timeout=15)

        self.assertFalse(res["timed_out"])
        self.assertEqual(res["returncode"], 0, res["stdout"] + res["stderr"])
        events = self.read_events(sb)
        adb_args = [" ".join(e["args"]) for e in events if e["tool"] == "adb"]
        scrcpy_args = [" ".join(e["args"]) for e in events if e["tool"] == "scrcpy"]
        self.assertTrue(any("wm size 720x1920 -d 4" in a for a in adb_args), adb_args)
        self.assertTrue(any("--window-y=1080" in a for a in scrcpy_args), scrcpy_args)
        self.assertNoLiveScrcpy(sb)

    # --- B. Batch / Windows Quoting, Config Parsing & Exit Codes ---

    def test_03_config_crlf_whitespace_and_negative_window_y(self):
        settings = (
            "   # Indented comment\r\n"
            "\r\n"
            "BOTTOM_WIDTH = 900   \t\r\n"
            "BOTTOM_HEIGHT=1600   \r\n"
            "BOTTOM_DENSITY=240\t\r\n"
            "TOP_BITRATE = 64M  \r\n"
            "BOTTOM_BITRATE = 32M  \r\n"
            "AUDIO_CODEC = aac  \r\n"
            "BOTTOM_WIN_Y = -1080  \r\n"
        )
        sb = self.create_sandbox(settings_text=settings)
        res = self.run_bat(sb, stdin_text="Q\n", timeout=15)

        self.assertFalse(res["timed_out"])
        self.assertEqual(res["returncode"], 0, res["stdout"] + res["stderr"])

        events = self.read_events(sb)
        adb_size_calls = [e["args"] for e in events if e["tool"] == "adb" and "size" in e["args"] and "reset" not in e["args"]]
        self.assertTrue(adb_size_calls, "No wm size call recorded")
        self.assertIn("900x1600", adb_size_calls[0], f"Whitespace corrupted size arg: {adb_size_calls[0]}")

        scrcpy_calls = [e["args"] for e in events if e["tool"] == "scrcpy"]
        self.assertEqual(len(scrcpy_calls), 2)
        self.assertIn("--video-bit-rate=64M", scrcpy_calls[0])
        self.assertIn("--audio-codec=aac", scrcpy_calls[0])
        self.assertIn("--video-bit-rate=32M", scrcpy_calls[1])
        self.assertIn("--window-y=-1080", scrcpy_calls[1])
        self.assertNoLiveScrcpy(sb)

    def test_04_config_malformed_and_injection_rejected(self):
        marker = "INJECTION_EXECUTED_MARKER"
        settings = (
            "MALFORMED_NO_EQUALS\n"
            "=missing_key\n"
            "BOTTOM_WIDTH=\n"
            "BOTTOM_WIDTH=notanumber\n"
            f"TOP_BITRATE=99M&echo {marker}\n"
            f'BOTTOM_BITRATE=48M"&echo {marker}\n'
            "AUDIO_CODEC=raw|calc\n"
            "PATH=C:\\nonexistent_evil_path\n"
            "ADB_PATH=C:\\evil\\adb.exe\n"
            "ERRORLEVEL=0\n"
            "BOTTOM_HEIGHT=1920\n"
        )
        sb = self.create_sandbox(settings_text=settings)
        res = self.run_bat(sb, stdin_text="Q\n", timeout=15)

        self.assertFalse(res["timed_out"])
        self.assertNotIn(marker, res["stdout"], "Command injection executed from settings.txt!")
        self.assertEqual(res["returncode"], 0, res["stdout"] + res["stderr"])

        # Defaults preserved when invalid values rejected, and ADB_PATH/PATH not clobbered
        events = self.read_events(sb)
        adb_args = [" ".join(e["args"]) for e in events if e["tool"] == "adb"]
        scrcpy_args = [" ".join(e["args"]) for e in events if e["tool"] == "scrcpy"]
        self.assertTrue(any("wm size 720x1920 -d 4" in a for a in adb_args), adb_args)
        self.assertTrue(any("--video-bit-rate=99M" in a and "--audio-codec=raw" in a for a in scrcpy_args), scrcpy_args)
        self.assertNoLiveScrcpy(sb)

    def test_05_special_chars_in_install_path(self):
        sb = self.create_sandbox(
            subdir_name="Thor & Dock (x64 Test) %VERSION%!",
            settings_text="BOTTOM_WIDTH=800\nBOTTOM_HEIGHT=1280\nBOTTOM_WIN_Y=1080\n",
        )
        res = self.run_bat(sb, stdin_text="Q\n", timeout=15, extra_env={"VERSION": "1"})

        self.assertFalse(res["timed_out"], res["stdout"] + res["stderr"])
        self.assertEqual(res["returncode"], 0, f"Failed in special-char path!\nSTDOUT:\n{res['stdout']}\nSTDERR:\n{res['stderr']}")
        events = self.read_events(sb)
        adb_args = [" ".join(e["args"]) for e in events if e["tool"] == "adb"]
        self.assertTrue(any("wm size 800x1280 -d 4" in a for a in adb_args), adb_args)
        self.assertEqual(self.read_vd_state(sb), {"active": 0, "desktops": ["Desktop 1"]})
        self.assertNoLiveScrcpy(sb)

    def test_06_caller_errorlevel_env_does_not_mask_failure(self):
        sb = self.create_sandbox(include_adb=False)
        res = self.run_bat(sb, stdin_text="", timeout=8, extra_env={"ERRORLEVEL": "0"})

        self.assertFalse(res["timed_out"], "Infinite loop when adb.exe missing!")
        self.assertNotEqual(res["returncode"], 0, "Expected non-zero exit code despite ERRORLEVEL=0 env!")

    def test_missing_parser_and_invalid_serial_do_not_fall_back_to_another_device(self):
        for serial in (None, "DEVICE_SERIAL=bad serial", "DEVICE_SERIAL=  ", "DEVICE_SERIAL: THOR"):
            with self.subTest(serial=serial):
                sb = self.create_sandbox(
                    settings_text=f"{serial or ''}\nBOTTOM_WIDTH=1\n",
                    scenario={"adb_devices": "PHONE:device"},
                )
                if serial is None:
                    parser = sb["app_dir"] / "scripts" / "parse-config.ps1"
                    parser.rename(parser.with_suffix(".disabled"))
                result = self.run_bat(sb, timeout=15)
                self.assertFalse(result["timed_out"])
                self.assertFalse(self.read_events(sb))
                self.assertNotEqual(result["returncode"], 0)

    def test_invalid_wait_override_keeps_configured_timeout(self):
        sb = self.create_sandbox(settings_text="WAIT_TIMEOUT=1\n", scenario={"adb_devices": "THOR:offline"})
        result = self.run_bat(sb, extra_env={"THORDOCK_WAIT_TIMEOUT": "2147483648"}, timeout=5)
        self.assertIn("Timed out after 1s", result["stdout"])

    # --- C. ADB Edge Cases ---

    def test_07_adb_missing_fails_fast(self):
        sb = self.create_sandbox(include_adb=False)
        res = self.run_bat(sb, stdin_text="", timeout=6)

        self.assertFalse(res["timed_out"], "Infinite loop when adb.exe is missing!")
        self.assertNotEqual(res["returncode"], 0, "Expected non-zero exit when adb.exe is missing")
        self.assertIn("adb", (res["stdout"] + res["stderr"]).lower())
        self.assertIsNone(self.read_vd_state(sb), "Virtual desktop should never be touched when adb.exe is missing")

    def test_08_scrcpy_missing_fails_fast_without_mutating_android_or_vd(self):
        sb = self.create_sandbox(include_scrcpy=False)
        res = self.run_bat(sb, stdin_text="", timeout=6)

        self.assertFalse(res["timed_out"])
        self.assertNotEqual(res["returncode"], 0, "Expected non-zero exit when scrcpy.exe is missing")
        self.assertEqual(self.read_events(sb), [], "Should not invoke ADB or VD when scrcpy.exe is missing!")

    def test_09_adb_unauthorized_reports_actionable_message_and_times_out(self):
        sb = self.create_sandbox(scenario={"adb_devices": "THOR_001:unauthorized"})
        res = self.run_bat(sb, stdin_text="", timeout=10, extra_env={"THORDOCK_WAIT_TIMEOUT": "1"})

        self.assertFalse(res["timed_out"], "Hung forever on unauthorized device!")
        self.assertNotEqual(res["returncode"], 0)
        combined = (res["stdout"] + res["stderr"]).lower()
        self.assertIn("unauthorized", combined, f"Expected actionable unauthorized message, got:\n{combined}")
        self.assertIsNone(self.read_vd_state(sb))

    def test_10_adb_multiple_devices_rejected_when_unconfigured(self):
        sb = self.create_sandbox(scenario={"adb_devices": "THOR_001:device,PHONE_002:device"})
        res = self.run_bat(sb, stdin_text="", timeout=10, extra_env={"THORDOCK_WAIT_TIMEOUT": "1"})

        self.assertFalse(res["timed_out"], "Hung forever when multiple ADB devices connected!")
        self.assertNotEqual(res["returncode"], 0)
        combined = (res["stdout"] + res["stderr"]).lower()
        self.assertTrue(
            "multiple" in combined or "device_serial" in combined,
            f"Expected clear multi-device error, got:\n{combined}",
        )
        self.assertIsNone(self.read_vd_state(sb))

    def test_discovered_serial_is_not_rewritten_by_cmd_expansion(self):
        sb = self.create_sandbox(scenario={"adb_devices": "THOR!_001:device"})
        result = self.run_bat(sb, stdin_text="")
        self.assertFalse(result["timed_out"])
        self.assertTrue(all(e["args"] == ["devices"] for e in self.read_events(sb)))

    def test_ambiguous_listing_never_selects_the_other_device(self):
        for serial in ("List", "bad serial"):
            with self.subTest(serial=serial):
                sb = self.create_sandbox(scenario={"adb_devices": f"{serial}:device,PHONE:device"})
                result = self.run_bat(sb, extra_env={"THORDOCK_WAIT_TIMEOUT": "1"})
                self.assertFalse(result["timed_out"])
                self.assertNotEqual(result["returncode"], 0)
                self.assertTrue(all(e["args"] == ["devices"] for e in self.read_events(sb)))

    def test_11_adb_multiple_devices_with_device_serial_and_mid_session_plug(self):
        # Part 1: Explicit DEVICE_SERIAL selects target when 2 devices present
        sb1 = self.create_sandbox(
            settings_text="DEVICE_SERIAL=THOR_001\n",
            scenario={"adb_devices": "THOR_001:device,PHONE_002:device"},
        )
        res1 = self.run_bat(sb1, stdin_text="Q\n", timeout=15)
        self.assertFalse(res1["timed_out"])
        self.assertEqual(res1["returncode"], 0, res1["stdout"] + res1["stderr"])
        events1 = self.read_events(sb1)
        scrcpy1 = [" ".join(e["args"]) for e in events1 if e["tool"] == "scrcpy"]
        self.assertEqual(len(scrcpy1), 2)
        self.assertTrue(all("--serial=THOR_001" in a for a in scrcpy1), scrcpy1)
        self.assertEqual(self.read_adb_state(sb1).get("stay_on"), "0")
        self.assertNoLiveScrcpy(sb1)

        # Part 2: Starts with 1 device, 2nd device plugs in mid-session -> teardown STILL succeeds via pinned serial!
        sb2 = self.create_sandbox(
            scenario={
                "adb_devices": "THOR_001:device",
                "plug_second_device_on_scrcpy": "1",
            }
        )
        res2 = self.run_bat(sb2, stdin_text="Q\n", timeout=15)
        self.assertFalse(res2["timed_out"])
        self.assertEqual(res2["returncode"], 0, res2["stdout"] + res2["stderr"])
        adb_state2 = self.read_adb_state(sb2)
        self.assertEqual(adb_state2.get("stay_on"), "0", "Cleanup ADB failed after 2nd device plugged in!")
        self.assertEqual(adb_state2.get("slept"), "1", "Cleanup sleep failed after 2nd device plugged in!")
        self.assertNoLiveScrcpy(sb2)

    def test_12_adb_sleep_wake_race_retries_and_succeeds(self):
        sb = self.create_sandbox(
            scenario={
                "adb_devices": "THOR_001:device",
                "wm_size_fail_count": "2",
            }
        )
        res = self.run_bat(sb, stdin_text="Q\n", timeout=15)

        self.assertFalse(res["timed_out"])
        self.assertEqual(res["returncode"], 0, res["stdout"] + res["stderr"])
        adb_state = self.read_adb_state(sb)
        self.assertGreaterEqual(int(adb_state.get("wm_size_attempts", "0")), 3, "Did not retry wm size during wake race!")
        self.assertEqual(adb_state.get("stay_on"), "0")
        self.assertEqual(self.read_vd_state(sb), {"active": 0, "desktops": ["Desktop 1"]})
        self.assertNoLiveScrcpy(sb)

    def test_failed_wake_after_write_restores_stay_awake(self):
        sb = self.create_sandbox(scenario={"fail_after_wake": "1"})
        result = self.run_bat(sb)
        self.assertNotEqual(result["returncode"], 0)
        self.assertEqual(self.read_adb_state(sb).get("stay_on"), "0")

    def test_13_adb_disconnect_mid_setup_aborts_and_no_orphaned_vd(self):
        sb = self.create_sandbox(
            scenario={
                "adb_devices": "THOR_001:device",
                "disconnect_after_wake": "1",
            }
        )
        res = self.run_bat(sb, stdin_text="", timeout=12)

        self.assertFalse(res["timed_out"])
        self.assertNotEqual(res["returncode"], 0, "Expected non-zero exit on mid-setup ADB disconnect!")
        self.assertIsNone(self.read_vd_state(sb), "Virtual desktop was orphaned despite mid-setup ADB disconnect!")
        events = self.read_events(sb)
        self.assertFalse(any(e["tool"] == "scrcpy" for e in events), "scrcpy should not launch after mid-setup ADB disconnect!")

    # --- D. Virtual Display & Teardown Safety ---

    def test_14_missing_display_index_aborts_and_rolls_back(self):
        sb = self.create_sandbox(
            scenario={
                "adb_devices": "THOR_001:device",
                "valid_displays": "0",
            }
        )
        res = self.run_bat(sb, stdin_text="", timeout=12)

        self.assertFalse(res["timed_out"])
        self.assertNotEqual(res["returncode"], 0, "Expected non-zero exit when Display 4 is missing!")
        self.assertIsNone(self.read_vd_state(sb), "Virtual desktop should not be created when Display 4 fails!")
        events = self.read_events(sb)
        self.assertFalse(any(e["tool"] == "scrcpy" for e in events), "scrcpy should not launch when Display 4 is missing!")
        # Android stay_on rolled back to 0!
        self.assertEqual(self.read_adb_state(sb).get("stay_on"), "0", "Android stay_on was not rolled back!")

    def test_15_shifted_display_index_configurable(self):
        sb = self.create_sandbox(
            settings_text="BOTTOM_DISPLAY_ID=2\n",
            scenario={
                "adb_devices": "THOR_001:device",
                "valid_displays": "0,2",
            },
        )
        res = self.run_bat(sb, stdin_text="Q\n", timeout=15)

        self.assertFalse(res["timed_out"])
        self.assertEqual(res["returncode"], 0, res["stdout"] + res["stderr"])
        events = self.read_events(sb)
        adb_args = [" ".join(e["args"]) for e in events if e["tool"] == "adb"]
        scrcpy_args = [" ".join(e["args"]) for e in events if e["tool"] == "scrcpy"]
        self.assertTrue(any("wm size 720x1920 -d 2" in a for a in adb_args), adb_args)
        self.assertTrue(any("--display-id=2" in a for a in scrcpy_args), scrcpy_args)
        self.assertEqual(self.read_adb_state(sb).get("display_2_size"), "reset")
        self.assertNoLiveScrcpy(sb)

    def test_failed_desktop_query_does_not_switch_to_desktop_zero(self):
        sb = self.create_sandbox(scenario={
            "vd_initial_count": "2", "vd_initial_active": "1", "vd_fail_query": "1",
        })
        result = self.run_bat(sb)
        self.assertEqual(self.read_vd_state(sb), {"active": 1, "desktops": ["Desktop 1", "Desktop 2"]})
        self.assertNotEqual(result["returncode"], 0)
        self.assertEqual(self.read_adb_state(sb).get("stay_on"), "0")

    def test_16_vd_creation_failure_rolls_back_without_removing_existing_desktop(self):
        sb = self.create_sandbox(
            scenario={
                "adb_devices": "THOR_001:device",
                "vd_initial_count": "2",
                "vd_initial_active": "1",
                "vd_fail_new": "1",
            }
        )
        res = self.run_bat(sb, stdin_text="", timeout=12)

        self.assertFalse(res["timed_out"])
        self.assertNotEqual(res["returncode"], 0, "Expected non-zero exit on VD /New failure!")
        events = self.read_events(sb)
        self.assertFalse(any(e["tool"] == "scrcpy" for e in events), "scrcpy launched even though VD /New failed!")
        vd_calls = [" ".join(e["args"]).lower() for e in events if e["tool"].startswith("virtualdesktop")]
        self.assertFalse(
            any("/r" in c or "/remove" in c for c in vd_calls),
            f"Cleanup removed an existing user desktop even though VD /New failed! Calls: {vd_calls}",
        )
        self.assertEqual(self.read_vd_state(sb), {"active": 1, "desktops": ["Desktop 1", "Desktop 2"]})
        self.assertEqual(self.read_adb_state(sb).get("stay_on"), "0")

    def test_17_partial_scrcpy_startup_failure_cleans_up_surviving_stream_and_vd(self):
        sb = self.create_sandbox(
            scenario={
                "adb_devices": "THOR_001:device",
                "scrcpy_fail_display": "4",
                "vd_initial_count": "2",
                "vd_initial_active": "1",
            }
        )
        # Do NOT send Q! ThorDock.bat MUST detect bottom scrcpy crashed and clean up automatically!
        res = self.run_bat(sb, stdin_text="", timeout=15)

        self.assertFalse(res["timed_out"], "Did not detect partial scrcpy startup failure (surviving top stream left orphaned)!")
        self.assertNotEqual(res["returncode"], 0, "Expected non-zero exit code on partial scrcpy failure!")
        self.assertNoLiveScrcpy(sb)
        self.assertEqual(self.read_vd_state(sb), {"active": 1, "desktops": ["Desktop 1", "Desktop 2"]})
        self.assertEqual(self.read_adb_state(sb).get("stay_on"), "0")

    def test_18_q_teardown_restores_non_zero_desktop_when_switched_and_indices_shifted(self):
        sb = self.create_sandbox(
            scenario={
                "adb_devices": "THOR_001:device",
                "vd_initial_count": "2",
                "vd_initial_active": "1",
                "user_mutates_vd_on_bottom_scrcpy": "1",
            }
        )
        res = self.run_bat(sb, stdin_text="Q\n", timeout=15)

        self.assertFalse(res["timed_out"])
        self.assertEqual(res["returncode"], 0, res["stdout"] + res["stderr"])
        vd_state = self.read_vd_state(sb)
        # Original Desktop 1, Desktop 2, plus UserExtraDesktop MUST remain intact; ThorDock removed; active restored to 1!
        self.assertEqual(
            vd_state,
            {"active": 1, "desktops": ["Desktop 1", "Desktop 2", "UserExtraDesktop"]},
            f"Teardown corrupted user virtual desktops or failed to restore original Desktop 1: {vd_state}",
        )
        self.assertNoLiveScrcpy(sb)

    def test_19_q_teardown_vd_remove_failure_still_switches_back_and_propagates_error(self):
        sb = self.create_sandbox(
            scenario={
                "adb_devices": "THOR_001:device",
                "vd_initial_count": "2",
                "vd_initial_active": "1",
                "vd_fail_remove": "1",
            }
        )
        res = self.run_bat(sb, stdin_text="Q\n", timeout=15)

        self.assertFalse(res["timed_out"])
        self.assertNotEqual(res["returncode"], 0, "Expected non-zero exit code when VD removal failed!")
        vd_state = self.read_vd_state(sb)
        self.assertEqual(
            vd_state["active"],
            1,
            f"Failed to switch back to original Desktop 1 after VD /Remove failed (blocked by /Break?): {vd_state}",
        )
        self.assertNoLiveScrcpy(sb)
        deadline = time.monotonic() + 5
        while list(sb["root"].glob("thordock_state_*.done")) and time.monotonic() < deadline:
            time.sleep(0.1)
        self.assertFalse(list(sb["root"].glob("thordock_state_*.done")))
        self.assertTrue(list(sb["root"].glob("thordock_state_*.cfg")))

    def test_watchdog_covers_interrupted_tools_and_a_persistent_shell(self):
        for step in ("wake", "desktop", "caller"):
            with self.subTest(step=step):
                sb = self.create_sandbox(scenario={"hold_after": step})
                if step == "caller":
                    # An aborted batch can return to an existing command prompt.
                    sb["bat"].write_text(sb["bat"].read_text().replace(
                        "echo Launching Thor Top Screen...", 'echo changed>"%THORDOCK_MOCK_DIR%\\changed"\nexit /b 2'
                    ))
                parent = subprocess.Popen(
                    f'cmd.exe /d /q /k call "{sb["bat"]}"',
                    cwd=sb["app_dir"], env=self.build_env(sb),
                    creationflags=subprocess.CREATE_NO_WINDOW,
                    stdin=subprocess.PIPE, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                )
                self._spawned_procs.append(parent)
                marker = sb["mock_dir"] / "changed"
                deadline = time.monotonic() + 12
                while not marker.exists() and time.monotonic() < deadline:
                    time.sleep(0.05)
                self.assertTrue(marker.exists())
                if step != "caller":
                    parent.kill()
                    parent.wait(timeout=5)
                deadline = time.monotonic() + 10
                while list(sb["root"].glob("thordock_state_*.cfg")) and time.monotonic() < deadline:
                    time.sleep(0.1)
                self.assertEqual(self.read_adb_state(sb).get("stay_on"), "0")
                if step == "caller":
                    self.assertIsNone(parent.poll())
                if step != "wake":
                    self.assertEqual(self.read_vd_state(sb), {"active": 0, "desktops": ["Desktop 1"]})

    def test_20_abrupt_termination_triggers_watchdog_cleanup(self):
        sb = self.create_sandbox(
            subdir_name="Dock & Mirror (test)",
            settings_text="DEVICE_SERIAL=THOR_001\nBOTTOM_DISPLAY_ID=2\n",
            scenario={
                "adb_devices": "THOR_001:device,PHONE:device",
                "valid_displays": "0,2",
                "vd_initial_count": "2",
                "vd_initial_active": "1",
            }
        )
        # Close cmd after the second stream starts but before its PID is recorded.
        launcher = sb["app_dir"] / "scripts" / "launch-scrcpy.ps1"
        launcher.write_text(launcher.read_text().replace(
            "if ($null -eq $proc)",
            "if ($env:THORDOCK_DISPLAY_ID -eq '2') { Start-Sleep -Seconds 2 }\nif ($null -eq $proc)",
        ))
        env = self.build_env(sb)
        bat_str = str(sb["bat"])
        proc = subprocess.Popen(
            f'cmd.exe /d /c call "{bat_str}"',
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            cwd=str(sb["app_dir"]),
            env=env,
        )
        self._spawned_procs.append(proc)

        # Wait until BOTH mock scrcpy processes have launched (session active)
        deadline = time.time() + 12.0
        while time.time() < deadline:
            if len(self._read_recorded_pids(sb["mock_dir"])) >= 2:
                break
            time.sleep(0.1)
        pids = self._read_recorded_pids(sb["mock_dir"])
        self.assertEqual(len(pids), 2, "Session never launched both scrcpy processes before kill test")

        # Abruptly kill ONLY cmd.exe (simulating X window-close / Ctrl+C termination bypassing :CLEANUP)
        subprocess.run(
            ["taskkill", "/PID", str(proc.pid), "/F"],
            capture_output=True,
            text=True,
            timeout=10,
        )
        proc.wait(timeout=5)
        for stream in (proc.stdin, proc.stdout, proc.stderr):
            if stream is not None:
                stream.close()

        # Wait for watchdog cleanup to terminate both mock scrcpy PIDs, restore VD, and reset Android!
        wait_deadline = time.time() + 10.0
        while time.time() < wait_deadline:
            adb_state = self.read_adb_state(sb)
            vd_state = self.read_vd_state(sb)
            alive = [p for p in pids if _is_pid_alive(p)]
            if (
                not alive
                and adb_state.get("stay_on") == "0"
                and adb_state.get("slept") == "1"
                and vd_state == {"active": 1, "desktops": ["Desktop 1", "Desktop 2"]}
            ):
                break
            time.sleep(0.15)

        self.assertNoLiveScrcpy(sb, wait_s=0.5)
        adb_state = self.read_adb_state(sb)
        self.assertEqual(adb_state.get("stay_on"), "0", f"Watchdog did not reset stay_on: {adb_state}")
        self.assertEqual(adb_state.get("display_2_size"), "reset")
        self.assertEqual(adb_state.get("display_2_density"), "reset")
        self.assertEqual(adb_state.get("slept"), "1", f"Watchdog did not sleep device: {adb_state}")
        self.assertEqual(
            self.read_vd_state(sb),
            {"active": 1, "desktops": ["Desktop 1", "Desktop 2"]},
            f"Watchdog did not restore Virtual Desktop: {self.read_vd_state(sb)}",
        )

    def test_21_mid_session_usb_unplug_cleans_up_vd_gracefully(self):
        sb = self.create_sandbox(
            scenario={
                "adb_devices": "THOR_001:device",
                "vd_initial_count": "2",
                "vd_initial_active": "1",
                "scrcpy_exit_after_ms": "4200",
                "disconnect_adb_on_scrcpy_exit": "1",
            }
        )
        # Hold the connection through startup, then disconnect without pressing Q.
        res = self.run_bat(sb, stdin_text="", timeout=15)

        self.assertFalse(res["timed_out"], "Hung after mid-session USB unplug!")
        self.assertIn("ACTIVE SESSION", res["stdout"])
        self.assertNotIn("System restored cleanly", res["stdout"])
        self.assertNoLiveScrcpy(sb)
        self.assertEqual(
            self.read_vd_state(sb),
            {"active": 1, "desktops": ["Desktop 1", "Desktop 2"]},
            "Failed to restore Virtual Desktop after mid-session USB unplug!",
        )

    def test_22_adb_offline_recovery_and_reconnect_timeout(self):
        # Part 1: Device starts offline for 2 polls, then comes online -> succeeds
        sb_ok = self.create_sandbox(
            scenario={
                "adb_devices": "THOR_001:offline",
                "adb_offline_polls": "2",
            }
        )
        res_ok = self.run_bat(sb_ok, stdin_text="Q\n", timeout=15, extra_env={"THORDOCK_WAIT_TIMEOUT": "5"})
        self.assertFalse(res_ok["timed_out"])
        self.assertEqual(res_ok["returncode"], 0, res_ok["stdout"] + res_ok["stderr"])
        self.assertIn("offline", res_ok["stdout"].lower())
        self.assertNoLiveScrcpy(sb_ok)

        # A second probe would find the device, but the wait budget is already spent.
        sb_to = self.create_sandbox(
            scenario={
                "adb_devices": "THOR_001:offline",
                "adb_offline_polls": "1",
            }
        )
        res_to = self.run_bat(sb_to, timeout=15, extra_env={"THORDOCK_WAIT_TIMEOUT": "1"})
        self.assertFalse(res_to["timed_out"])
        self.assertNotEqual(res_to["returncode"], 0)
        self.assertIn("offline", (res_to["stdout"] + res_to["stderr"]).lower())
        self.assertIsNone(self.read_vd_state(sb_to))

    def test_23_teardown_does_not_kill_unrelated_scrcpy_process(self):
        sb = self.create_sandbox(scenario={"adb_devices": "THOR_001:device"})
        # Launch an unrelated mock scrcpy.exe process outside ThorDock
        unrelated_env = self.build_env(sb)
        unrelated = subprocess.Popen(
            [str(sb["bin_dir"] / "scrcpy.exe"), "--display-id=99"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            env=unrelated_env,
        )
        self._spawned_procs.append(unrelated)
        time.sleep(0.2)
        self.assertTrue(_is_pid_alive(unrelated.pid), "Unrelated mock scrcpy failed to start")

        try:
            res = self.run_bat(sb, stdin_text="Q\n", timeout=15)
            self.assertFalse(res["timed_out"])
            self.assertEqual(res["returncode"], 0, res["stdout"] + res["stderr"])
            self.assertTrue(
                _is_pid_alive(unrelated.pid),
                "Teardown killed an unrelated scrcpy.exe process instead of only tracked PIDs!",
            )
        finally:
            _kill_pid_tree(unrelated.pid)
            unrelated.wait(timeout=5)

    def test_24_launch_scrcpy_commandlinetoargvw_quoting(self):
        sb = self.create_sandbox(scenario={"adb_devices": "THOR_001:device"})
        ps_script = sb["app_dir"] / "scripts" / "launch-scrcpy.ps1"
        scrcpy_exe = sb["bin_dir"] / "scrcpy.exe"
        adb_exe = sb["bin_dir"] / "adb.exe"

        tricky_title = r'Thor "Top" \dir' + "\\"
        tricky_serial = 'SER"NOSPACE'
        env = self.build_env(
            sb,
            extra_env={
                "THORDOCK_SCRCPY": str(scrcpy_exe),
                "THORDOCK_ADB_PATH": str(adb_exe),
                "THORDOCK_ACTIVE_SERIAL": tricky_serial,
                "THORDOCK_DISPLAY_ID": "0",
                "THORDOCK_WIN_TITLE": tricky_title,
                "THORDOCK_WIN_Y": "0",
                "THORDOCK_BITRATE": "48M",
                "THORDOCK_AUDIO_CODEC": "opus",
                "THORDOCK_NO_AUDIO": "0",
                "THORDOCK_ENABLE_GAMEPAD": "0",
            },
        )
        res = subprocess.run(
            [
                "powershell.exe",
                "-NoProfile",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(ps_script),
            ],
            capture_output=True,
            text=True,
            env=env,
            timeout=15,
        )
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        launched_pid = int(res.stdout.strip().splitlines()[-1])
        try:
            deadline = time.time() + 5.0
            scrcpy_events = []
            while time.time() < deadline:
                scrcpy_events = [e for e in self.read_events(sb) if e["tool"] == "scrcpy"]
                if scrcpy_events:
                    break
                time.sleep(0.05)
            self.assertTrue(scrcpy_events, "Mock scrcpy never logged its launch arguments")
            args = scrcpy_events[0]["args"]
            self.assertIn(f"--serial={tricky_serial}", args, f"Quote-without-whitespace corrupted: {args}")
            self.assertIn(f"--window-title={tricky_title}", args, f"Trailing backslash/quote corrupted: {args}")
            self.assertIn("--fullscreen", args, f"Subsequent flags swallowed by broken quoting: {args}")
        finally:
            _kill_pid_tree(launched_pid)

    def test_watchdog_preserves_recovery_state_after_failed_removal(self):
        sb = self.create_sandbox(scenario={"vd_initial_count": "2", "vd_fail_remove": "1"})
        state = sb["root"] / "state.cfg"
        state.write_text(
            f"VD_PATH={sb['bin_dir'] / 'VirtualDesktop11-24H2.exe'}\n"
            "VD_CREATED=1\nTHOR_VD_NAME=Desktop 2\nORIG_VD=0\n", encoding="utf-8",
        )
        result = subprocess.run([
            "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
            str(sb["app_dir"] / "scripts" / "cleanup-watchdog.ps1"),
            "-StateFile", str(state), "-DoneFile", str(sb["root"] / "done"),
        ], env=self.build_env(sb), creationflags=subprocess.CREATE_NO_WINDOW, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(state.exists())
        self.assertEqual(self.read_vd_state(sb)["active"], 0)

    def test_stop_streams_reports_incomplete_recovery_state(self):
        sb = self.create_sandbox()
        state = sb["root"] / "state.cfg"
        for contents in (None, "TOP_STARTED=1", f"TOP_PID={os.getpid()}"):
            with self.subTest(contents=contents):
                if contents:
                    state.write_text(contents, encoding="utf-8")
                result = subprocess.run([
                    "powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
                    str(sb["app_dir"] / "scripts" / "cleanup-watchdog.ps1"),
                    "-StopStreams", "-StateFile", str(state),
                ], env=self.build_env(sb, {"TOP_PID": str(os.getpid())}), creationflags=subprocess.CREATE_NO_WINDOW, timeout=10)
                self.assertNotEqual(result.returncode, 0)

    def test_25_watchdog_quoting_pid_reuse_guard_and_display_id_validation(self):
        sb = self.create_sandbox(scenario={"adb_devices": "THOR_001:device"})
        watchdog_ps = sb["app_dir"] / "scripts" / "cleanup-watchdog.ps1"

        # Part A: Verify Quote-Arg in cleanup-watchdog.ps1 follows Windows CommandLineToArgvW rules
        ps_quote_check = (
            "$src = Get-Content -LiteralPath $env:WD_SCRIPT -Raw; "
            "$m = [regex]::Match($src, 'function Quote-Arg[\\s\\S]*?\\r?\\n\\}'); "
            "if (-not $m.Success) { throw 'Quote-Arg not found' }; "
            "Invoke-Expression $m.Value; "
            "$cases = @('', 'plain', 'C:\\My Dir\\', 'a\"b', 'a\\\"b\\'); "
            "$cases | ForEach-Object { Quote-Arg $_ }"
        )
        env_q = self.build_env(sb, extra_env={"WD_SCRIPT": str(watchdog_ps)})
        res_q = subprocess.run(
            ["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_quote_check],
            capture_output=True,
            text=True,
            env=env_q,
            timeout=15,
        )
        self.assertEqual(res_q.returncode, 0, res_q.stdout + res_q.stderr)
        quoted_lines = res_q.stdout.splitlines()
        self.assertEqual(len(quoted_lines), 5, quoted_lines)
        self.assertEqual(quoted_lines[0], '""')
        self.assertEqual(quoted_lines[2], r'"C:\My Dir\\"')
        self.assertEqual(quoted_lines[3], r'"a\"b"')
        self.assertEqual(quoted_lines[4], r'"a\\\"b\\"')

        # A recycled PID can belong to another instance of the same executable.
        unrelated = subprocess.Popen(
            [str(sb["bin_dir"] / "scrcpy.exe"), "--display-id=99"],
            env=self.build_env(sb),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self._spawned_procs.append(unrelated)
        short_parent = subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(0.2)"],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self._spawned_procs.append(short_parent)

        state_file = sb["root"] / "watchdog_state.txt"
        done_file = sb["root"] / "watchdog_done.flag"
        state_file.write_text(
            "\n".join(
                [
                    f"TOP_PID={unrelated.pid}",
                    "TOP_STARTED=1",
                    "ANDROID_MODIFIED=1",
                    f"ADB_PATH={sb['bin_dir'] / 'adb.exe'}",
                    "ACTIVE_SERIAL=THOR_001",
                    "BOTTOM_DISPLAY_ID=4;evil",
                    "VD_CREATED=0",
                ]
            ),
            encoding="utf-8",
        )

        try:
            res_w = subprocess.run(
                [
                    "powershell.exe",
                    "-NoProfile",
                    "-ExecutionPolicy",
                    "Bypass",
                    "-File",
                    str(watchdog_ps),
                    "-WatchParentPid",
                    str(short_parent.pid),
                    "-StateFile",
                    str(state_file),
                    "-DoneFile",
                    str(done_file),
                ],
                capture_output=True,
                text=True,
                env=self.build_env(sb),
                timeout=15,
            )
            self.assertEqual(res_w.returncode, 0, res_w.stdout + res_w.stderr)
            self.assertTrue(
                _is_pid_alive(unrelated.pid),
                "Watchdog killed another stream after PID reuse!",
            )
            adb_events = [e["args"] for e in self.read_events(sb) if e["tool"] == "adb"]
            joined_adb = [" ".join(a) for a in adb_events]
            self.assertTrue(
                any("wm size reset -d 4" in line for line in joined_adb),
                f"Watchdog did not sanitize invalid BOTTOM_DISPLAY_ID to 4: {joined_adb}",
            )
            self.assertFalse(
                any("4;evil" in line for line in joined_adb),
                f"Watchdog passed unsanitized BOTTOM_DISPLAY_ID to adb: {joined_adb}",
            )
            state_file.write_text("ANDROID_MODIFIED=1\nACTIVE_SERIAL=THOR_001\nBOTTOM_DISPLAY_ID=0\n"
                                  f"ADB_PATH={sb['bin_dir'] / 'adb.exe'}\n", encoding="utf-8")
            subprocess.run(res_w.args, env=self.build_env(sb), check=True, timeout=10,
                           creationflags=subprocess.CREATE_NO_WINDOW)
            self.assertNotIn("display_0_size", self.read_adb_state(sb))
        finally:
            _kill_pid_tree(unrelated.pid)
            unrelated.wait(timeout=5)


if __name__ == "__main__":
    unittest.main(verbosity=2)
