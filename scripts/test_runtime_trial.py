from pathlib import Path
import tempfile
import unittest

import runtime_trial as trial


class Trials(unittest.TestCase):
    def test_wrong_digest_and_changed_or_missing_files(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder).resolve()
            inputs = root / "inputs"
            inputs.mkdir()
            guest = inputs / "flight.wasm"
            guest.write_bytes(b"original")
            plan = {"schema": 1, "runner": trial.digest(Path(trial.__file__)),
                    "files": trial.inventory(inputs), "relatedArtifacts": {}}
            trial.save(root / "trial.json", plan)
            pin = trial.digest(root / "trial.json")
            self.assertEqual(trial.approved(root, pin), plan)
            with self.assertRaisesRegex(ValueError, "digest"):
                trial.approved(root, "0"*64)
            guest.write_bytes(b"modified")
            with self.assertRaisesRegex(ValueError, "staged"):
                trial.approved(root, pin)
            guest.unlink()
            with self.assertRaisesRegex(ValueError, "staged"):
                trial.approved(root, pin)

    def test_schedule_and_save(self):
        self.assertEqual(trial.schedule(1441, 120, "KeyE"),
                         "45f9ea1fe47baabd5fe864a0bd561d4571895b3ad4274de6e0878dfa26c62ddc")
        with self.assertRaisesRegex(ValueError, "cut"):
            trial.check_state("flight", 1441, b"TDF1\xa0\x05\0\0\0")
        with self.assertRaisesRegex(ValueError, "bore"):
            trial.check_state("volume", 3, b"VXL1"+bytes(76))

    def test_raw_stall_and_surface_checks(self):
        view = dict(outputSize=[1920, 1080], surfaceSize=[1920, 1080],
                    adapter="NVIDIA GeForce RTX 3060 (Vulkan, DiscreteGpu)",
                    targetHz=120, exit="frame-limit", presented=101,
                    resizes=0, captures=0, warmupFrames=0, gpu={"readbackBytes": 0},
                    intervalUs=dict(count=100, p95=16666, p99=33300))
        raw = [33300001, 90000000] + [16666666]*98
        report = dict(presentation=view, presentIntervalsNs=raw)
        self.assertEqual(trial.presentation(report, 101), {"p95": 16666666, "p99": 33300001})
        self.assertEqual(raw[0], 33300001)
        for suffix in (" Ti", " Laptop GPU"):
            wrong = f"NVIDIA GeForce RTX 3060{suffix} (Vulkan, DiscreteGpu)"
            with self.assertRaisesRegex(ValueError, "wrong adapter"):
                trial.presentation(dict(report, presentation={**view, "adapter": wrong}), 101)
        for change in (dict(surfaceSize=[960, 540]), dict(resizes=1), dict(captures=1),
                       dict(presented=100), dict(exit="cancelled")):
            with self.assertRaises(ValueError):
                trial.presentation(dict(report, presentation={**view, **change}), 101)
        with self.assertRaisesRegex(ValueError, "incomplete interval"):
            trial.presentation(dict(report, presentIntervalsNs=raw[:-1]), 101)


if __name__ == "__main__":
    unittest.main()
