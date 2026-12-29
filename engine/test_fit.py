import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import fit
import inference
from profiles import Local


class FirstModel(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        (self.root / "llama-server.exe").touch()
        self.enterContext(patch.dict(fit.RUNTIMES, vulkan=self.root))
        self.enterContext(patch.object(inference, "RESERVE", 2048))
        self.ram = self.enterContext(
            patch.object(inference, "ram", return_value=[16384, 3789])
        )
        self.run_device = self.enterContext(patch.object(subprocess, "run"))

    def test_graphics(self):
        for name, gib in [
            ("Integrated", 16),
            ("Dedicated", 6),
            ("Dedicated", 12),
            ("Dedicated", 24),
        ]:
            with self.subTest(gib=gib):
                self.run_device.return_value.stdout = f"Available devices:\n  Vulkan0: {name} ({gib * 1024} MiB, 5120 MiB free)\n"
                result = fit.suggest("vulkan")
                self.assertEqual(
                    result["cards"], [{"name": name, "total": gib * 1024, "free": 5120}]
                )
                self.assertEqual(len(result["models"]), 1)
        self.run_device.return_value.stdout = "Available devices:\n"
        self.assertEqual(fit.suggest("vulkan")["cards"], [])
        self.ram.return_value = [16384, 1000]
        self.assertEqual(fit.suggest("vulkan")["models"], [])

    def test_probe_failure(self):
        for error in [
            OSError(),
            subprocess.TimeoutExpired("probe", 4),
            subprocess.CalledProcessError(1, "probe"),
        ]:
            self.run_device.side_effect = error
            result = fit.suggest("vulkan")
            self.assertIsNone(result["cards"])
            self.assertEqual(len(result["models"]), 1)
            self.assertEqual(self.run_device.call_args.kwargs["timeout"], 4)

    @patch("inference.subprocess.Popen")
    def test_loader_boundaries(self, start):
        self.run_device.return_value.stdout = "Available devices:\n"
        start.return_value.poll.return_value = None
        cancel = Mock()
        cancel.wait.return_value = cancel.is_set.return_value = False
        file = self.root / "sample.gguf"
        file.write_bytes(b"GGUF")
        for count, (_, _, size, _) in enumerate(fit.MODELS, 1):
            for layers in [0, 999]:
                runtime = inference.Runtime()
                runtime.call = Mock(
                    side_effect=[
                        {"status": "ok"},
                        {"data": [{}]},
                        {"default_generation_settings": {"n_ctx": 8192}},
                    ]
                )
                model = Local(label="Sample", path=str(file), layers=layers)
                with patch(
                    "inference.Path",
                    return_value=Mock(
                        is_file=lambda: True,
                        open=file.open,
                        stat=lambda size=size: Mock(st_size=size, st_mtime_ns=1),
                    ),
                ):
                    self.ram.return_value = [16384, fit.required(size) - 1]
                    self.assertEqual(len(fit.suggest("vulkan")["models"]), count - 1)
                    with self.assertRaisesRegex(ValueError, "free memory"):
                        runtime.load(model, Mock(), cancel)
                    self.ram.return_value[1] += 1
                    self.assertEqual(len(fit.suggest("vulkan")["models"]), count)
                    runtime.load(model, Mock(), cancel)
                    self.assertEqual(runtime.label, "Sample")
