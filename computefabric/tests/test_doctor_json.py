import contextlib
import importlib.util
import io
import json
import sys
import unittest
from pathlib import Path
from unittest import mock

SRC = Path(__file__).resolve().parents[1] / "ComputeAgent" / "src"
sys.path.insert(0, str(SRC))
try:
    spec = importlib.util.spec_from_file_location("cf_cli_test", SRC / "cli.py")
    cli = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(cli)
finally:
    if str(SRC) in sys.path:
        sys.path.remove(str(SRC))

SPECS = {
    "CPU": {"brand": "Test CPU", "physicalCores": 4},
    "RAM": {"total": 16 * 1024 ** 3, "free": 8 * 1024 ** 3},
    "GPU": [{"name": "Test GPU", "memoryFreeMB": 1000, "memoryTotalMB": 2000}],
}


class DoctorJsonTest(unittest.TestCase):
    def run_doctor(self, argv):
        out = io.StringIO()
        with mock.patch.object(cli, "_get_system_info", return_value=SPECS), mock.patch.object(
            cli, "_detect_cuda_version", return_value="12.4"
        ), contextlib.redirect_stdout(out):
            code = cli.main(argv)
        return code, out.getvalue()

    def test_json_schema(self):
        code, output = self.run_doctor(["doctor", "--json"])
        self.assertEqual(code, 0)
        report = json.loads(output)
        self.assertEqual(
            set(report),
            {"python", "os", "cpu", "ram", "gpus", "cudaDriver", "recommendedPytorchTag", "modules"},
        )
        self.assertEqual(report["cpu"]["brand"], "Test CPU")
        self.assertEqual(report["ram"]["totalGB"], 16.0)
        self.assertEqual(report["gpus"][0]["name"], "Test GPU")
        self.assertEqual(report["cudaDriver"], "12.4")
        self.assertEqual(report["recommendedPytorchTag"], "cu124")
        self.assertIn("torch", report["modules"])

    def test_default_output_unchanged(self):
        code, output = self.run_doctor(["doctor"])
        self.assertEqual(code, 0)
        self.assertIn("=== ComputeFabric Cloud Worker Doctor ===", output)
        self.assertIn("CUDA Drv: 12.4", output)


if __name__ == "__main__":
    unittest.main()
