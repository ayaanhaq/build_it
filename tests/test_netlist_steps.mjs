import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGenerateServer } from "../server/generateServer.ts";
import { FakeModelClient } from "../src/generatePipeline.ts";
import {
  deriveStepsFromNetlist,
  isElectronicsNetlistRequest,
} from "../src/netlistSteps.ts";

function runPythonCheckerSync(netlist) {
  const proc = spawnSync("python3", ["-I", "checker.py"], {
    input: JSON.stringify(netlist),
    encoding: "utf8",
  });
  return JSON.parse(proc.stdout);
}

async function runTests() {
  const results = {
    slice1FourStepsWithPinNames: {},
    twoLedsOneGpioOrderingAndPins: {},
    unconnectedAndCustomPins: {},
    unknownPinFailsWithCheckerError: {},
    serverUnknownPinFailsWithCheckerError: {},
    requestRoutingTwoLeds: {},
    passed: true,
  };

  // 1. Slice 1 LED netlist derives 4 steps with the same pin names and dependency order
  {
    const slice1 = {
      name: "blink_led",
      parts: { pi: "raspberry_pi_4", led1: "led", r1: "resistor" },
      values: { r1: 330 },
      nets: {
        SIGNAL: ["pi.GPIO17", "r1.a"],
        LED_ANODE: ["r1.b", "led1.anode"],
        GND: ["pi.GND", "led1.cathode"],
      },
    };
    const checkerRes = runPythonCheckerSync(slice1);
    const steps = deriveStepsFromNetlist(slice1);
    const valid =
      checkerRes.ok === true &&
      steps.length === 4 &&
      steps[0].parts.some((p) => p.id === "pi_board") &&
      !steps[0].parts.some((p) => p.id === "led1_body") &&
      steps[1].parts.some((p) => p.id === "r1_body") &&
      steps[1].description.includes("pi.GPIO17") &&
      steps[1].description.includes("r1.a") &&
      steps[2].parts.some((p) => p.id === "led1_body") &&
      steps[2].description.includes("r1.b") &&
      steps[2].description.includes("led1.anode") &&
      steps[2].description.includes("led1.cathode") &&
      steps[2].description.includes("pi.GND") &&
      steps[3].title.toLowerCase().includes("continuity") &&
      steps[3].description.includes("SIGNAL") &&
      steps[3].description.includes("LED_ANODE") &&
      steps[3].description.includes("GND") &&
      steps[3].description.includes("pi.GPIO17") &&
      steps[3].description.includes("r1.a") &&
      steps[3].description.includes("r1.b") &&
      steps[3].description.includes("led1.anode") &&
      steps[3].description.includes("led1.cathode") &&
      steps[3].description.includes("pi.GND");

    results.slice1FourStepsWithPinNames = {
      checkerOk: checkerRes.ok,
      stepCount: steps.length,
      titles: steps.map((s) => s.title),
      valid,
    };
    if (!valid) results.passed = false;
  }

  // 2. Second verified netlist: two LEDs on one GPIO pin through separate resistors
  {
    const twoLeds = {
      name: "dual_led_gpio17",
      parts: {
        pi: "raspberry_pi_4",
        led1: "led",
        led2: "led",
        r1: "resistor",
        r2: "resistor",
      },
      values: { r1: 330, r2: 330 },
      nets: {
        SIGNAL: ["pi.GPIO17", "r1.a", "r2.a"],
        LED1_ANODE: ["r1.b", "led1.anode"],
        LED2_ANODE: ["r2.b", "led2.anode"],
        GND: ["pi.GND", "led1.cathode", "led2.cathode"],
      },
    };
    const checkerRes = runPythonCheckerSync(twoLeds);
    const steps = deriveStepsFromNetlist(twoLeds);

    const stepIndexOf = (partId) =>
      steps.findIndex((s) => s.parts.some((p) => p.id === `${partId}_body` || p.id === `${partId}_board`));

    const piIdx = stepIndexOf("pi");
    const r1Idx = stepIndexOf("r1");
    const r2Idx = stepIndexOf("r2");
    const led1Idx = stepIndexOf("led1");
    const led2Idx = stepIndexOf("led2");
    const lastStep = steps[steps.length - 1];

    const valid =
      checkerRes.ok === true &&
      steps.length === 6 &&
      piIdx === 0 &&
      r1Idx > piIdx &&
      r2Idx > piIdx &&
      led1Idx > r1Idx &&
      led2Idx > r2Idx &&
      steps[r1Idx].description.includes("pi.GPIO17") &&
      steps[r1Idx].description.includes("r1.a") &&
      steps[r2Idx].description.includes("pi.GPIO17") &&
      steps[r2Idx].description.includes("r2.a") &&
      steps[led1Idx].description.includes("r1.b") &&
      steps[led1Idx].description.includes("led1.anode") &&
      steps[led1Idx].description.includes("led1.cathode") &&
      steps[led1Idx].description.includes("pi.GND") &&
      steps[led2Idx].description.includes("r2.b") &&
      steps[led2Idx].description.includes("led2.anode") &&
      steps[led2Idx].description.includes("led2.cathode") &&
      steps[led2Idx].description.includes("pi.GND") &&
      lastStep.title.toLowerCase().includes("continuity") &&
      lastStep.description.includes("pi.GPIO17") &&
      lastStep.description.includes("r1.a") &&
      lastStep.description.includes("r2.a") &&
      lastStep.description.includes("led1.anode") &&
      lastStep.description.includes("led2.anode") &&
      lastStep.description.includes("led1.cathode") &&
      lastStep.description.includes("led2.cathode");

    results.twoLedsOneGpioOrderingAndPins = {
      checkerOk: checkerRes.ok,
      stepCount: steps.length,
      order: { piIdx, r1Idx, r2Idx, led1Idx, led2Idx },
      titles: steps.map((s) => s.title),
      valid,
    };
    if (!valid) results.passed = false;
  }

  // 3. Custom GPIO pin names & unconnected component placed in Step 1
  {
    const customNetlist = {
      name: "custom_pin_led",
      parts: {
        pi: "raspberry_pi_4",
        spare_r: "resistor",
        r_cur: "resistor",
        status_led: "led",
      },
      values: { spare_r: 1000, r_cur: 470 },
      nets: {
        DRIVE: ["pi.GPIO23", "r_cur.b"],
        ANODE: ["r_cur.a", "status_led.anode"],
        RETURN: ["pi.GND", "status_led.cathode"],
      },
    };
    const steps = deriveStepsFromNetlist(customNetlist);
    const valid =
      steps.length === 4 &&
      steps[0].parts.some((p) => p.id === "pi_board") &&
      steps[0].parts.some((p) => p.id === "spare_r_body") &&
      steps[1].description.includes("pi.GPIO23") &&
      steps[1].description.includes("r_cur.b") &&
      steps[1].description.includes("470") &&
      steps[2].description.includes("r_cur.a") &&
      steps[2].description.includes("status_led.anode") &&
      steps[2].description.includes("status_led.cathode");

    results.unconnectedAndCustomPins = {
      stepCount: steps.length,
      step1PartIds: steps[0].parts.map((p) => p.id),
      valid,
    };
    if (!valid) results.passed = false;
  }

  // 4. Netlist with an unknown pin fails derivation with the exact checker.py error
  {
    const badNetlist = {
      name: "unknown_pin",
      parts: { pi: "raspberry_pi_4", r1: "resistor", led1: "led" },
      values: { r1: 330 },
      nets: {
        SIGNAL: ["pi.GPIO99", "r1.a"],
        LED_ANODE: ["r1.b", "led1.anode"],
        GND: ["pi.GND", "led1.cathode"],
      },
    };
    const checkerRes = runPythonCheckerSync(badNetlist);
    let thrownMessage = "";
    try {
      deriveStepsFromNetlist(badNetlist);
    } catch (err) {
      thrownMessage = err instanceof Error ? err.message : String(err);
    }
    const expectedCheckerError = checkerRes.errors?.[0] ?? "";
    const valid =
      checkerRes.ok === false &&
      expectedCheckerError.includes("has no pin 'GPIO99'") &&
      thrownMessage === expectedCheckerError;

    results.unknownPinFailsWithCheckerError = {
      expectedCheckerError,
      thrownMessage,
      valid,
    };
    if (!valid) results.passed = false;
  }

  // 5. Server SSE rejects unknown pin via checker.py with exact checker error and 0 steps
  {
    const tempLogDir = mkdtempSync(join(tmpdir(), "build-it-unknown-pin-"));
    const badNetlistJson = JSON.stringify({
      name: "unknown_pin_server",
      parts: { pi: "raspberry_pi_4", r1: "resistor", led1: "led" },
      values: { r1: 330 },
      nets: {
        SIGNAL: ["pi.GPIO99", "r1.a"],
        LED_ANODE: ["r1.b", "led1.anode"],
        GND: ["pi.GND", "led1.cathode"],
      },
    });
    const { server, url } = await startGenerateServer({
      port: 0,
      logDir: tempLogDir,
      env: { GEMINI_API_KEY: "FAKE_KEY_FOR_TEST" },
      clientFactory: () => new FakeModelClient([[badNetlistJson]]),
    });
    try {
      const resp = await fetch(`${url}/api/generate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:5173",
        },
        body: JSON.stringify({ request: "light an LED from a Raspberry Pi GPIO pin" }),
      });
      const text = await resp.text();
      const blocks = text
        .replace(/\r\n/g, "\n")
        .split("\n\n")
        .filter((b) => b.trim());
      const events = blocks.map((b) => {
        const lines = b.split("\n");
        const ev = lines.find((l) => l.startsWith("event:"))?.slice(6).trim();
        const data = JSON.parse(lines.find((l) => l.startsWith("data:"))?.slice(5).trim() ?? "{}");
        return { event: ev, data };
      });
      const stepEvents = events.filter((e) => e.event === "step");
      const errEvent = events.find((e) => e.event === "error");
      const valid =
        stepEvents.length === 0 &&
        errEvent?.data?.stepCount === 0 &&
        typeof errEvent?.data?.message === "string" &&
        errEvent.data.message.includes("Part 'pi' (raspberry_pi_4) has no pin 'GPIO99' in net 'SIGNAL'");

      results.serverUnknownPinFailsWithCheckerError = {
        stepCount: stepEvents.length,
        errorMessage: errEvent?.data?.message,
        valid,
      };
      if (!valid) results.passed = false;
    } finally {
      await new Promise((resolve) => server.close(resolve));
      rmSync(tempLogDir, { recursive: true, force: true });
    }
  }

  // 6. Routing detects both single and two-LED electronics prompts
  {
    const singleMatch = isElectronicsNetlistRequest("light an LED from a Raspberry Pi GPIO pin");
    const dualMatch = isElectronicsNetlistRequest(
      "light two LEDs from one Raspberry Pi GPIO pin using separate resistors"
    );
    const nonElectronics = isElectronicsNetlistRequest("build a 2-shelf bookcase");
    const valid = singleMatch === true && dualMatch === true && nonElectronics === false;
    results.requestRoutingTwoLeds = { singleMatch, dualMatch, nonElectronics, valid };
    if (!valid) results.passed = false;
  }

  process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  if (!results.passed) process.exit(1);
}

runTests().catch((err) => {
  process.stderr.write(String(err) + "\n");
  process.exit(1);
});
