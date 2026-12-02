import json
import subprocess
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
TEST_MJS = REPO_ROOT / "tests" / "test_placement.mjs"


class PlacementTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        proc = subprocess.run(
            ["node", "--experimental-strip-types", str(TEST_MJS)],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            check=True,
        )
        cls.data = json.loads(proc.stdout)

    def test_box_on_top_lands_at_expected_position(self):
        self.assertTrue(self.data["boxOnTop"]["valid"], self.data["boxOnTop"])

    def test_offset_moves_in_face_plane_only(self):
        self.assertTrue(
            self.data["offsetInPlaneOnly"]["valid"], self.data["offsetInPlaneOnly"]
        )

    def test_cycle_and_unknown_target_rejected(self):
        self.assertTrue(
            self.data["cycleAndUnknownRejected"]["valid"],
            self.data["cycleAndUnknownRejected"],
        )

    def test_fit_check_attached_passes_and_floating_rejected(self):
        self.assertTrue(self.data["fitCheck"]["valid"], self.data["fitCheck"])

    def test_prompt_and_retry_behavior(self):
        self.assertTrue(
            self.data["promptAndRetry"]["valid"], self.data["promptAndRetry"]
        )

    def test_desk_fixture_renders_and_validates(self):
        self.assertTrue(self.data["deskFixture"]["valid"], self.data["deskFixture"])


if __name__ == "__main__":
    unittest.main()
