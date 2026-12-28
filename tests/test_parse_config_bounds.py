import os
import subprocess
import tempfile
import unittest
from pathlib import Path


PARSER = Path(__file__).resolve().parents[1] / "scripts" / "parse-config.ps1"


class ParseConfigBoundsTests(unittest.TestCase):
    def parse(self, lines):
        with tempfile.TemporaryDirectory() as directory:
            settings = Path(directory) / "settings.txt"
            settings.write_bytes("\r\n".join(lines).encode("utf-8"))
            result = subprocess.run(
                [
                    "powershell.exe", "-NoProfile", "-NonInteractive",
                    "-ExecutionPolicy", "Bypass", "-File", str(PARSER),
                ],
                cwd=directory,
                env={**os.environ, "THORDOCK_CONFIG_FILE": str(settings), "THORDOCK_WAIT_TIMEOUT": ""},
                creationflags=subprocess.CREATE_NO_WINDOW,
                capture_output=True,
                text=True,
                timeout=15,
            )
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout.splitlines(), result.stderr.splitlines()

    def test_inclusive_endpoints(self):
        lines = [
            "BOTTOM_WIDTH=320", "BOTTOM_HEIGHT=3840", "BOTTOM_DENSITY=100",
            "BOTTOM_WIDTH=3840", "BOTTOM_HEIGHT=320", "BOTTOM_DENSITY=640",
        ]
        self.assertEqual(self.parse(lines), (lines, []))

    def test_secondary_display_and_timeout_bounds(self):
        output, warnings = self.parse([
            "BOTTOM_DISPLAY_ID=1", "BOTTOM_DISPLAY_ID=0", "BOTTOM_DISPLAY_ID=64",
            "BOTTOM_DISPLAY_ID=65", "WAIT_TIMEOUT=08", "WAIT_TIMEOUT=2147483648",
        ])
        self.assertEqual(output, ["BOTTOM_DISPLAY_ID=1", "BOTTOM_DISPLAY_ID=64", "WAIT_TIMEOUT=8"])
        self.assertEqual(len(warnings), 3)

    def test_stream_arguments_fit_the_launcher_ranges(self):
        valid = [
            "TOP_DISPLAY_ID=0", "TOP_DISPLAY_ID=2147483647", "BOTTOM_WIN_Y=-32767",
            "BOTTOM_WIN_Y=32767", "TOP_BITRATE=2147M", "BOTTOM_BITRATE=2147483K",
            "TOP_BITRATE=64000000", "AUDIO_CODEC=opus",
        ]
        invalid = [
            "TOP_DISPLAY_ID=2147483648", "BOTTOM_WIN_Y=-32768", "BOTTOM_WIN_Y=32768",
            "TOP_BITRATE=2148M", "BOTTOM_BITRATE=2147484K", "TOP_BITRATE=1G",
            "BOTTOM_BITRATE=" + "9" * 500, "AUDIO_CODEC=mp3",
        ]
        output, warnings = self.parse(valid + invalid + ["TOP_DISPLAY_ID=08", "AUDIO_CODEC=AAC"])
        self.assertEqual(output, valid + ["TOP_DISPLAY_ID=8", "AUDIO_CODEC=aac"])
        self.assertEqual(len(warnings), len(invalid))

    def test_invalid_values_warn_without_overriding_defaults(self):
        lines = [
            "BOTTOM_WIDTH=319", "BOTTOM_WIDTH=3841",
            "BOTTOM_HEIGHT=319", "BOTTOM_HEIGHT=3841",
            "BOTTOM_DENSITY=99", "BOTTOM_DENSITY=641",
            "BOTTOM_WIDTH=2147483648", "BOTTOM_HEIGHT=1", "BOTTOM_DENSITY=12x",
        ]
        lines.extend(f"BOTTOM_{key}=" + "9" * 500 for key in ("WIDTH", "HEIGHT", "DENSITY"))
        output, warnings = self.parse(lines)
        self.assertEqual(output, [])
        self.assertEqual(len(warnings), len(lines))
        for number, (line, warning) in enumerate(zip(lines, warnings), 1):
            self.assertIn("[WARN]", warning)
            self.assertIn(f"line {number}:", warning)
            self.assertIn(line.split("=")[0], warning)

    def test_invalid_repeats_keep_previous_values_and_parsing_continues(self):
        output, warnings = self.parse([
            "  # display settings", "", " BOTTOM_WIDTH = 1080 ", "BOTTOM_WIDTH=1",
            "BOTTOM_HEIGHT=1920", "BOTTOM_HEIGHT=3841",
            "BOTTOM_DENSITY=320", "BOTTOM_DENSITY=99",
            "BOTTOM_WIN_Y=-120", "TOP_BITRATE=48M",
        ])
        self.assertEqual(output, [
            "BOTTOM_WIDTH=1080", "BOTTOM_HEIGHT=1920", "BOTTOM_DENSITY=320",
            "BOTTOM_WIN_Y=-120", "TOP_BITRATE=48M",
        ])
        self.assertEqual(len(warnings), 3)
