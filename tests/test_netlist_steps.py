import json
import subprocess
import unittest
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
TEST_MJS = REPO_ROOT / "tests" / "test_netlist_steps.mjs"


class NetlistStepsTests(unittest.TestCase):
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

    def test_overall_passed(self):
        self.assertTrue(self.data.get("passed"))

    def test_slice1_four_steps_with_pin_names(self):
        res = self.data["slice1FourStepsWithPinNames"]
        self.assertEqual(res["stepCount"], 4)
        self.assertTrue(res["valid"], res)

    def test_two_leds_one_gpio_ordering_and_pins(self):
        res = self.data["twoLedsOneGpioOrderingAndPins"]
        self.assertEqual(res["stepCount"], 6)
        self.assertTrue(res["valid"], res)

    def test_unconnected_and_custom_pins(self):
        res = self.data["unconnectedAndCustomPins"]
        self.assertTrue(res["valid"], res)

    def test_unknown_pin_fails_with_checker_error(self):
        res = self.data["unknownPinFailsWithCheckerError"]
        self.assertTrue(res["valid"], res)

    def test_server_unknown_pin_fails_with_checker_error(self):
        res = self.data["serverUnknownPinFailsWithCheckerError"]
        self.assertTrue(res["valid"], res)

    def test_request_routing_single_and_two_leds(self):
        res = self.data["requestRoutingTwoLeds"]
        self.assertTrue(res["valid"], res)


if __name__ == "__main__":
    unittest.main()
