using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;

namespace ThorDockMock
{
    internal static class Program
    {
        private static string _mockDir;
        private static Dictionary<string, string> _cfg;

        private static int Main(string[] args)
        {
            _mockDir = Environment.GetEnvironmentVariable("THORDOCK_MOCK_DIR");
            if (string.IsNullOrEmpty(_mockDir))
            {
                Console.Error.WriteLine("THORDOCK_MOCK_DIR is not set");
                return 99;
            }

            _cfg = LoadKeyValueFile(Path.Combine(_mockDir, "scenario.cfg"));
            string exeName = Path.GetFileNameWithoutExtension(Environment.GetCommandLineArgs()[0]).ToLowerInvariant();
            LogEvent(exeName, args);

            if (exeName == "adb")
            {
                return RunAdb(args);
            }
            if (exeName == "scrcpy")
            {
                return RunScrcpy(args);
            }
            if (exeName.StartsWith("virtualdesktop"))
            {
                return RunVirtualDesktop(args);
            }

            Console.Error.WriteLine("Unknown mock tool: " + exeName);
            return 98;
        }

        private static int RunAdb(string[] args)
        {
            return WithLock("adb", () =>
            {
                string statePath = Path.Combine(_mockDir, "adb_state.cfg");
                var state = LoadKeyValueFile(statePath);

                int callCount = GetInt(state, "call_count", 0) + 1;
                state["call_count"] = callCount.ToString(CultureInfo.InvariantCulture);

                // Parse optional -s <serial>
                string targetSerial = null;
                int idx = 0;
                while (idx < args.Length)
                {
                    if (args[idx] == "-s" && idx + 1 < args.Length)
                    {
                        targetSerial = args[idx + 1];
                        idx += 2;
                    }
                    else
                    {
                        break;
                    }
                }
                string[] cmd = args.Skip(idx).ToArray();
                string joined = string.Join(" ", cmd);

                // Dynamic device list from scenario + state
                var devices = GetCurrentDevices(state);

                // Mid-session disconnect trigger
                if (GetBool(state, "disconnected", false))
                {
                    devices.Clear();
                }

                if (cmd.Length >= 1 && cmd[0] == "devices")
                {
                    Console.WriteLine("List of devices attached");
                    foreach (var d in devices)
                    {
                        Console.WriteLine(d.Key + "\t" + d.Value);
                    }
                    // Handle transient offline recovery
                    int offlinePolls = GetInt(_cfg, "adb_offline_polls", 0);
                    int seenPolls = GetInt(state, "devices_polls", 0) + 1;
                    state["devices_polls"] = seenPolls.ToString(CultureInfo.InvariantCulture);
                    if (offlinePolls > 0 && seenPolls >= offlinePolls)
                    {
                        state["recovered_from_offline"] = "1";
                    }
                    SaveKeyValueFile(statePath, state);
                    return 0;
                }

                // Resolve target device for get-state / shell
                string resolvedSerial = null;
                string resolvedState = null;

                if (targetSerial != null)
                {
                    if (!devices.TryGetValue(targetSerial, out resolvedState))
                    {
                        Console.Error.WriteLine("error: device '" + targetSerial + "' not found");
                        SaveKeyValueFile(statePath, state);
                        return 1;
                    }
                    resolvedSerial = targetSerial;
                }
                else
                {
                    if (devices.Count == 0)
                    {
                        Console.Error.WriteLine("error: no devices/emulators found");
                        SaveKeyValueFile(statePath, state);
                        return 1;
                    }
                    if (devices.Count > 1)
                    {
                        Console.Error.WriteLine("error: more than one device/emulator");
                        SaveKeyValueFile(statePath, state);
                        return 1;
                    }
                    var first = devices.First();
                    resolvedSerial = first.Key;
                    resolvedState = first.Value;
                }

                if (resolvedState == "unauthorized")
                {
                    Console.Error.WriteLine("error: device unauthorized.");
                    SaveKeyValueFile(statePath, state);
                    return 1;
                }
                if (resolvedState == "offline")
                {
                    Console.Error.WriteLine("error: device offline");
                    SaveKeyValueFile(statePath, state);
                    return 1;
                }

                if (cmd.Length >= 1 && cmd[0] == "get-state")
                {
                    Console.WriteLine("device");
                    SaveKeyValueFile(statePath, state);
                    return 0;
                }

                if (cmd.Length >= 1 && cmd[0] == "shell")
                {
                    string shellCmd = string.Join(" ", cmd.Skip(1));

                    if (shellCmd.StartsWith("settings put global stay_on_while_plugged_in "))
                    {
                        string val = cmd[cmd.Length - 1];
                        state["stay_on"] = val;
                        if (val == "7" && GetBool(_cfg, "disconnect_after_wake", false))
                        {
                            state["disconnected"] = "1";
                        }
                        SaveKeyValueFile(statePath, state);
                        if (val == "7") HoldAfter("wake");
                        if (val == "7" && GetBool(_cfg, "fail_after_wake", false)) return 1;
                        return 0;
                    }

                    if (shellCmd == "input keyevent 224")
                    {
                        state["woken"] = "1";
                        SaveKeyValueFile(statePath, state);
                        return 0;
                    }

                    if (shellCmd == "input keyevent 223")
                    {
                        state["slept"] = "1";
                        SaveKeyValueFile(statePath, state);
                        return 0;
                    }

                    if (shellCmd == "wm dismiss-keyguard")
                    {
                        state["unlocked"] = "1";
                        SaveKeyValueFile(statePath, state);
                        return 0;
                    }

                    if (shellCmd.StartsWith("wm size "))
                    {
                        string disp = ExtractFlagValue(cmd, "-d") ?? "0";
                        string validDisplays = GetStr(_cfg, "valid_displays", "0,4");
                        var validSet = new HashSet<string>(validDisplays.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries));

                        bool isReset = cmd.Contains("reset");
                        if (!isReset)
                        {
                            int attempts = GetInt(state, "wm_size_attempts", 0) + 1;
                            state["wm_size_attempts"] = attempts.ToString(CultureInfo.InvariantCulture);

                            int failCount = GetInt(_cfg, "wm_size_fail_count", 0);
                            if (!validSet.Contains(disp) || attempts <= failCount)
                            {
                                Console.Error.WriteLine("Error: Display " + disp + " not found");
                                SaveKeyValueFile(statePath, state);
                                return 1;
                            }

                            // Find WxH argument
                            string sizeVal = cmd.Skip(3).FirstOrDefault(x => x.Contains("x") && x != "-d") ?? "";
                            state["display_" + disp + "_size"] = sizeVal;
                        }
                        else
                        {
                            state["display_" + disp + "_size"] = "reset";
                        }
                        SaveKeyValueFile(statePath, state);
                        return 0;
                    }

                    if (shellCmd.StartsWith("wm density "))
                    {
                        string disp = ExtractFlagValue(cmd, "-d") ?? "0";
                        string validDisplays = GetStr(_cfg, "valid_displays", "0,4");
                        var validSet = new HashSet<string>(validDisplays.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries));

                        bool isReset = cmd.Contains("reset");
                        if (!isReset)
                        {
                            int attempts = GetInt(state, "wm_density_attempts", 0) + 1;
                            state["wm_density_attempts"] = attempts.ToString(CultureInfo.InvariantCulture);

                            int failCount = GetInt(_cfg, "wm_density_fail_count", 0);
                            if (!validSet.Contains(disp) || attempts <= failCount)
                            {
                                Console.Error.WriteLine("Error: Display " + disp + " not found");
                                SaveKeyValueFile(statePath, state);
                                return 1;
                            }

                            string densityVal = cmd.Length > 3 ? cmd[3] : "";
                            state["display_" + disp + "_density"] = densityVal;
                        }
                        else
                        {
                            state["display_" + disp + "_density"] = "reset";
                        }
                        SaveKeyValueFile(statePath, state);
                        return 0;
                    }

                    SaveKeyValueFile(statePath, state);
                    return 0;
                }

                SaveKeyValueFile(statePath, state);
                return 0;
            });
        }

        private static Dictionary<string, string> GetCurrentDevices(Dictionary<string, string> state)
        {
            var result = new Dictionary<string, string>(StringComparer.Ordinal);
            string raw = GetStr(_cfg, "adb_devices", "THOR_001:device");
            if (!string.IsNullOrEmpty(raw))
            {
                foreach (string entry in raw.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    int sep = entry.IndexOf(':');
                    if (sep > 0)
                    {
                        string serial = entry.Substring(0, sep).Trim();
                        string st = entry.Substring(sep + 1).Trim();
                        if (st == "offline" && GetBool(state, "recovered_from_offline", false))
                        {
                            st = "device";
                        }
                        result[serial] = st;
                    }
                }
            }
            if (GetBool(state, "second_device_plugged", false))
            {
                result["PHONE_LATE_002"] = "device";
            }
            return result;
        }

        private static int RunScrcpy(string[] args)
        {
            string displayId = "";
            foreach (string a in args)
            {
                if (a.StartsWith("--display-id=", StringComparison.OrdinalIgnoreCase))
                {
                    displayId = a.Substring("--display-id=".Length);
                }
            }

            // Record PID for leak verification
            WithLock("pids", () =>
            {
                string pidPath = Path.Combine(_mockDir, "pids.log");
                File.AppendAllText(pidPath, Process.GetCurrentProcess().Id + "\t" + displayId + "\t" + string.Join(" ", args) + Environment.NewLine);
                return 0;
            });

            // Optional mid-session hook: plug a 2nd device after scrcpy starts
            if (GetBool(_cfg, "plug_second_device_on_scrcpy", false))
            {
                WithLock("adb", () =>
                {
                    string statePath = Path.Combine(_mockDir, "adb_state.cfg");
                    var state = LoadKeyValueFile(statePath);
                    state["second_device_plugged"] = "1";
                    SaveKeyValueFile(statePath, state);
                    return 0;
                });
            }

            // Optional mid-session hook: mutate VD state after bottom scrcpy starts (user switches desktop & adds another)
            if (GetBool(_cfg, "user_mutates_vd_on_bottom_scrcpy", false) && displayId != "0")
            {
                WithLock("vd", () =>
                {
                    string vdPath = Path.Combine(_mockDir, "vd_state.txt");
                    if (File.Exists(vdPath))
                    {
                        var lines = File.ReadAllLines(vdPath).ToList();
                        if (lines.Count >= 2)
                        {
                            // User creates a new desktop and switches to Desktop 0
                            lines.Add("UserExtraDesktop");
                            lines[0] = "0";
                            File.WriteAllLines(vdPath, lines.ToArray());
                        }
                    }
                    return 0;
                });
            }

            // Check simulated crash for this display
            string failDisplay = GetStr(_cfg, "scrcpy_fail_display", "");
            if (!string.IsNullOrEmpty(failDisplay) && failDisplay == displayId)
            {
                Console.Error.WriteLine("ERROR: Could not start scrcpy on display " + displayId);
                return 1;
            }

            // Optional timed exit (simulates USB unplug / mid-session crash)
            int exitAfterMs = GetInt(_cfg, "scrcpy_exit_after_ms", 0);
            if (exitAfterMs > 0)
            {
                if (GetBool(_cfg, "disconnect_adb_on_scrcpy_exit", false))
                {
                    Thread.Sleep(exitAfterMs);
                    WithLock("adb", () =>
                    {
                        string statePath = Path.Combine(_mockDir, "adb_state.cfg");
                        var state = LoadKeyValueFile(statePath);
                        state["disconnected"] = "1";
                        SaveKeyValueFile(statePath, state);
                        return 0;
                    });
                    return 0;
                }
                Thread.Sleep(exitAfterMs);
                return 0;
            }

            // Stay alive until terminated (cap at 30s safety net so nothing can ever linger)
            int maxMs = GetInt(_cfg, "scrcpy_max_ms", 30000);
            Thread.Sleep(maxMs);
            return 0;
        }

        private static int RunVirtualDesktop(string[] args)
        {
            return WithLock("vd", () =>
            {
                string vdPath = Path.Combine(_mockDir, "vd_state.txt");
                List<string> desktops;
                int activeIndex;

                if (File.Exists(vdPath))
                {
                    var lines = File.ReadAllLines(vdPath);
                    activeIndex = lines.Length > 0 ? ParseInt(lines[0], 0) : 0;
                    desktops = lines.Skip(1).ToList();
                }
                else
                {
                    int initialCount = GetInt(_cfg, "vd_initial_count", 1);
                    activeIndex = GetInt(_cfg, "vd_initial_active", 0);
                    desktops = new List<string>();
                    for (int i = 0; i < initialCount; i++)
                    {
                        desktops.Add("Desktop " + (i + 1));
                    }
                }

                bool breakOnError = true;
                int rc = 0;

                foreach (string rawArg in args)
                {
                    string arg = rawArg.Trim();
                    if (arg.StartsWith("/") || arg.StartsWith("-"))
                    {
                        arg = arg.Substring(1);
                    }

                    string cmdName = arg;
                    string param = null;
                    int colon = arg.IndexOf(':');
                    if (colon >= 0)
                    {
                        cmdName = arg.Substring(0, colon);
                        param = arg.Substring(colon + 1);
                    }
                    string upper = cmdName.ToUpperInvariant();

                    if (upper == "BREAK" || upper == "B")
                    {
                        breakOnError = true;
                        continue;
                    }
                    if (upper == "CONTINUE" || upper == "CO")
                    {
                        breakOnError = false;
                        continue;
                    }
                    if (upper == "QUIET" || upper == "Q" || upper == "VERBOSE" || upper == "V")
                    {
                        continue;
                    }

                    if (upper == "GETCURRENTDESKTOP" || upper == "GCD")
                    {
                        rc = GetBool(_cfg, "vd_fail_query", false) ? -1 : activeIndex;
                        if (rc >= 0) Console.WriteLine("Current desktop: " + activeIndex);
                    }
                    else if (upper == "COUNT" || upper == "C")
                    {
                        rc = desktops.Count;
                        Console.WriteLine("Count of desktops: " + desktops.Count);
                    }
                    else if (upper == "NEW" || upper == "N")
                    {
                        if (GetBool(_cfg, "vd_fail_new", false))
                        {
                            Console.Error.WriteLine("Error creating new virtual desktop");
                            rc = -1;
                        }
                        else
                        {
                            desktops.Add("Desktop " + (desktops.Count + 1));
                            rc = desktops.Count - 1;
                            Console.WriteLine("Virtual desktop number " + rc + " created");
                        }
                    }
                    else if (upper == "NAME" || upper == "NA")
                    {
                        if (rc >= 0 && rc < desktops.Count && param != null)
                        {
                            desktops[rc] = param;
                            Console.WriteLine("Set name of desktop number " + rc + " to '" + param + "'");
                        }
                        else
                        {
                            Console.Error.WriteLine("Error setting desktop name");
                            rc = -1;
                        }
                    }
                    else if (upper == "SWITCH" || upper == "S")
                    {
                        int target = ResolveDesktopIndex(desktops, param, rc);
                        if (target >= 0 && target < desktops.Count)
                        {
                            activeIndex = target;
                            rc = target;
                            Console.WriteLine("Switching to virtual desktop number " + target);
                        }
                        else
                        {
                            Console.Error.WriteLine("Error switching to desktop: " + param);
                            rc = -1;
                        }
                    }
                    else if (upper == "REMOVE" || upper == "R")
                    {
                        if (GetBool(_cfg, "vd_fail_remove", false))
                        {
                            Console.Error.WriteLine("Error removing virtual desktop");
                            rc = -1;
                        }
                        else
                        {
                            int target = ResolveDesktopIndex(desktops, param, rc);
                            if (desktops.Count <= 1 || target < 0 || target >= desktops.Count)
                            {
                                Console.Error.WriteLine("Error removing desktop: " + (param ?? rc.ToString()));
                                rc = -1;
                            }
                            else
                            {
                                desktops.RemoveAt(target);
                                if (activeIndex >= desktops.Count)
                                {
                                    activeIndex = desktops.Count - 1;
                                }
                                else if (activeIndex > target)
                                {
                                    activeIndex--;
                                }
                                rc = target;
                                Console.WriteLine("Removing virtual desktop number " + target);
                            }
                        }
                    }
                    else
                    {
                        Console.Error.WriteLine("Error in parameter '" + rawArg + "'");
                        rc = -2;
                    }

                    if (rc < 0 && breakOnError)
                    {
                        break;
                    }
                }

                var outLines = new List<string> { activeIndex.ToString(CultureInfo.InvariantCulture) };
                outLines.AddRange(desktops);
                File.WriteAllLines(vdPath, outLines.ToArray());
                if (args.Contains("/New")) HoldAfter("desktop");
                return rc;
            });
        }

        private static void HoldAfter(string step)
        {
            if (GetStr(_cfg, "hold_after", "") != step) return;
            File.WriteAllText(Path.Combine(_mockDir, "changed"), step);
            Thread.Sleep(750);
        }

        private static int ResolveDesktopIndex(List<string> desktops, string param, int pipelineIndex)
        {
            if (string.IsNullOrEmpty(param))
            {
                return pipelineIndex;
            }
            if (param.Equals("LAST", StringComparison.OrdinalIgnoreCase) || param.Equals("*LAST*", StringComparison.OrdinalIgnoreCase))
            {
                return desktops.Count - 1;
            }
            int parsed;
            if (int.TryParse(param, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed))
            {
                return parsed;
            }
            for (int i = 0; i < desktops.Count; i++)
            {
                if (desktops[i].IndexOf(param, StringComparison.OrdinalIgnoreCase) >= 0)
                {
                    return i;
                }
            }
            return -1;
        }

        private static string ExtractFlagValue(string[] args, string flag)
        {
            for (int i = 0; i < args.Length - 1; i++)
            {
                if (args[i] == flag)
                {
                    return args[i + 1];
                }
            }
            return null;
        }

        private static void LogEvent(string tool, string[] args)
        {
            WithLock("log", () =>
            {
                string logPath = Path.Combine(_mockDir, "events.log");
                string line = DateTime.UtcNow.ToString("O") + "\t" + tool + "\t" + Process.GetCurrentProcess().Id + "\t" + string.Join(" | ", args);
                File.AppendAllText(logPath, line + Environment.NewLine, Encoding.UTF8);
                return 0;
            });
        }

        private static int WithLock(string name, Func<int> action)
        {
            string hash = Math.Abs(_mockDir.ToLowerInvariant().GetHashCode()).ToString(CultureInfo.InvariantCulture);
            using (var mutex = new Mutex(false, "Global\\ThorDockMock_" + hash + "_" + name))
            {
                bool acquired = false;
                try
                {
                    acquired = mutex.WaitOne(10000);
                }
                catch (AbandonedMutexException)
                {
                    acquired = true;
                }
                try
                {
                    return action();
                }
                finally
                {
                    if (acquired)
                    {
                        mutex.ReleaseMutex();
                    }
                }
            }
        }

        private static Dictionary<string, string> LoadKeyValueFile(string path)
        {
            var dict = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            if (!File.Exists(path))
            {
                return dict;
            }
            foreach (string line in File.ReadAllLines(path))
            {
                string trimmed = line.Trim();
                if (trimmed.Length == 0 || trimmed.StartsWith("#"))
                {
                    continue;
                }
                int eq = trimmed.IndexOf('=');
                if (eq > 0)
                {
                    dict[trimmed.Substring(0, eq).Trim()] = trimmed.Substring(eq + 1).Trim();
                }
            }
            return dict;
        }

        private static void SaveKeyValueFile(string path, Dictionary<string, string> dict)
        {
            var lines = dict.Select(kv => kv.Key + "=" + kv.Value).ToArray();
            File.WriteAllLines(path, lines);
        }

        private static string GetStr(Dictionary<string, string> dict, string key, string fallback)
        {
            string val;
            return dict.TryGetValue(key, out val) ? val : fallback;
        }

        private static int GetInt(Dictionary<string, string> dict, string key, int fallback)
        {
            string val;
            return dict.TryGetValue(key, out val) ? ParseInt(val, fallback) : fallback;
        }

        private static bool GetBool(Dictionary<string, string> dict, string key, bool fallback)
        {
            string val;
            if (!dict.TryGetValue(key, out val))
            {
                return fallback;
            }
            return val == "1" || val.Equals("true", StringComparison.OrdinalIgnoreCase);
        }

        private static int ParseInt(string val, int fallback)
        {
            int parsed;
            return int.TryParse(val, NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed) ? parsed : fallback;
        }
    }
}
