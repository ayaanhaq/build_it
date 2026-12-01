/**
 * Deterministic Netlist-to-SceneStep Derivation (Part 2, Slice 1)
 *
 * Converts a checker-verified JSON netlist into 4 SceneStep objects
 * without calling any LLM.
 */

import type { ScenePart, SceneStep } from "./types.ts";

export interface Netlist {
  name: string;
  parts: Record<string, string>;
  values?: Record<string, number>;
  nets: Record<string, string[]>;
}

const DEFAULT_CAMERA_PRESET = {
  distance: 28,
  phi: 1.0,
  theta: 0.6,
};

/**
 * Returns true if the user prompt is requesting an electronics/circuit build
 * that should go through the Part 2 netlist + checker.py pipeline.
 */
export function isElectronicsNetlistRequest(request: string): boolean {
  const lower = request.toLowerCase();
  return (
    /\b(led|raspberry\s*pi|gpio|resistor|netlist|circuit|pir\s*sensor|ws2812|level\s*shifter)\b/.test(
      lower
    ) && !/\b(bookcase|desk|stool|chair|shelf\s+support|l-bracket|bracket|cabinet|table)\b/.test(lower)
  );
}

/**
 * Builds a structured prompt instructing the model to propose a JSON netlist
 * conforming to schemas/netlist.schema.json and parts.json.
 */
export function buildNetlistPrompt(
  request: string,
  netlistSchema: unknown,
  partsLibrary: unknown
): string {
  const schemaStr =
    typeof netlistSchema === "string"
      ? netlistSchema
      : JSON.stringify(netlistSchema, null, 2);
  const partsStr =
    typeof partsLibrary === "string"
      ? partsLibrary
      : JSON.stringify(partsLibrary, null, 2);

  return [
    "=== ELECTRONICS NETLIST GENERATION INSTRUCTIONS ===",
    `User Request: ${request}`,
    "",
    "=== TARGET NETLIST SCHEMA ===",
    schemaStr,
    "",
    "=== AVAILABLE PARTS LIBRARY (parts.json) ===",
    partsStr,
    "",
    "=== RULES ===",
    "Output ONLY a single JSON object conforming to the Netlist schema (no markdown code blocks, no extra prose).",
    "Every component type in 'parts' must exist in parts.json.",
    "Every pin reference in 'nets' must use '<part_id>.<pin>' notation and reference valid pins in parts.json.",
    "For LEDs driven from a 3.3V GPIO pin (16 mA max), place a current-limiting resistor (e.g. 330 ohm) in series between GPIO and LED anode, and connect LED cathode to GND.",
  ].join("\n");
}

function findOtherPinInNet(
  netPins: string[],
  excludeRef: string,
  predicate: (pinRef: string) => boolean
): string | undefined {
  return netPins.find((p) => p !== excludeRef && predicate(p));
}

/**
 * Deterministically derives 4 SceneStep objects (in viewer cm units)
 * from a verified Slice 1 netlist.
 */
export function deriveStepsFromNetlist(netlist: Netlist): SceneStep[] {
  const parts = netlist.parts ?? {};
  const values = netlist.values ?? {};
  const nets = netlist.nets ?? {};

  const piId =
    Object.keys(parts).find((id) => parts[id] === "raspberry_pi_4") ??
    Object.keys(parts).find((id) => id === "pi") ??
    "pi";
  const ledId =
    Object.keys(parts).find((id) => parts[id] === "led") ??
    Object.keys(parts).find((id) => id.startsWith("led")) ??
    "led1";
  const resistorId =
    Object.keys(parts).find((id) => parts[id] === "resistor") ??
    Object.keys(parts).find((id) => id.startsWith("r")) ??
    "r1";

  const resistorOhms = values[resistorId] ?? 330;

  let gpioPinRef = `${piId}.GPIO17`;
  let resSignalPinRef = `${resistorId}.a`;
  let resAnodePinRef = `${resistorId}.b`;
  let ledAnodePinRef = `${ledId}.anode`;
  let ledCathodePinRef = `${ledId}.cathode`;
  let gndPinRef = `${piId}.GND`;

  for (const pinList of Object.values(nets)) {
    const ledAnode = pinList.find((p) => p === `${ledId}.anode`);
    if (ledAnode) {
      ledAnodePinRef = ledAnode;
      const resPin = findOtherPinInNet(pinList, ledAnode, (p) =>
        p.startsWith(`${resistorId}.`)
      );
      if (resPin) {
        resAnodePinRef = resPin;
        const otherSide = resPin.endsWith(".a") ? `${resistorId}.b` : `${resistorId}.a`;
        resSignalPinRef = otherSide;
      }
    }

    const ledCathode = pinList.find((p) => p === `${ledId}.cathode`);
    if (ledCathode) {
      ledCathodePinRef = ledCathode;
      const gndPin = findOtherPinInNet(
        pinList,
        ledCathode,
        (p) => p.endsWith(".GND") || p.startsWith(`${piId}.`)
      );
      if (gndPin) {
        gndPinRef = gndPin;
      }
    }
  }

  for (const pinList of Object.values(nets)) {
    if (pinList.includes(resSignalPinRef)) {
      const gpioCandidate = findOtherPinInNet(pinList, resSignalPinRef, (p) =>
        p.startsWith(`${piId}.`)
      );
      if (gpioCandidate) {
        gpioPinRef = gpioCandidate;
      }
    }
  }

  const gpioShortPin = gpioPinRef.split(".")[1] || "GPIO17";

  const piBoardPart: ScenePart = {
    id: `${piId}_board`,
    name: `Raspberry Pi 4 (${piId})`,
    primitive: "box",
    dimensions: { width: 8.5, height: 0.5, depth: 5.6 },
    position: { x: -4.0, y: 0.25, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
    color: "leaf",
    material: "pcb",
    step: 1,
    qty: 1,
  };

  const ledBodyPart: ScenePart = {
    id: `${ledId}_body`,
    name: `5mm LED (${ledId})`,
    primitive: "cylinder",
    dimensions: { radius: 0.25, height: 0.8, radialSegments: 24 },
    position: { x: 4.5, y: 0.4, z: 0 },
    rotation: { x: 0, y: 0, z: 0 },
    color: "red",
    material: "epoxy",
    step: 1,
    qty: 1,
  };

  const resistorPart: ScenePart = {
    id: `${resistorId}_body`,
    name: `${resistorOhms} Ω Resistor (${resistorId})`,
    primitive: "cylinder",
    dimensions: { radius: 0.15, height: 0.7, radialSegments: 16 },
    position: { x: 0.5, y: 0.2, z: -1.0 },
    rotation: { x: 0, y: 0, z: 90 },
    color: "tan",
    material: "ceramic",
    step: 2,
    qty: 1,
  };

  const gpioWirePart: ScenePart = {
    id: "wire_gpio_to_resistor",
    name: `Orange Jumper Wire (${gpioPinRef} → ${resSignalPinRef})`,
    primitive: "cylinder",
    dimensions: { radius: 0.06, height: 4.2, radialSegments: 12 },
    position: { x: -1.7, y: 0.35, z: -0.5 },
    rotation: { x: 0, y: 12, z: 90 },
    color: "orange",
    material: "pvc",
    step: 2,
    qty: 1,
  };

  const anodeWirePart: ScenePart = {
    id: "wire_resistor_to_led_anode",
    name: `Yellow Jumper Wire (${resAnodePinRef} → ${ledAnodePinRef})`,
    primitive: "cylinder",
    dimensions: { radius: 0.06, height: 3.8, radialSegments: 12 },
    position: { x: 2.5, y: 0.35, z: -0.5 },
    rotation: { x: 0, y: -15, z: 90 },
    color: "sun",
    material: "pvc",
    step: 3,
    qty: 1,
  };

  const gndWirePart: ScenePart = {
    id: "wire_led_cathode_to_gnd",
    name: `Black Jumper Wire (${ledCathodePinRef} → ${gndPinRef})`,
    primitive: "cylinder",
    dimensions: { radius: 0.06, height: 8.0, radialSegments: 12 },
    position: { x: 0.2, y: 0.15, z: 1.4 },
    rotation: { x: 0, y: 0, z: 90 },
    color: "ink",
    material: "pvc",
    step: 3,
    qty: 1,
  };

  const multimeterProbePart: ScenePart = {
    id: "multimeter_probe",
    name: "Multimeter Continuity Probe",
    primitive: "box",
    dimensions: { width: 1.4, height: 0.4, depth: 0.8 },
    position: { x: 0.5, y: 1.2, z: 2.4 },
    rotation: { x: 0, y: 0, z: 0 },
    color: "sun",
    material: "abs",
    step: 4,
    qty: 1,
  };

  return [
    {
      stepNumber: 1,
      title: "Place Raspberry Pi and LED",
      subtitle: "Power Off · Base Components",
      description: `Place the Raspberry Pi (${piId}) and the LED (${ledId}) on the workspace with all power disconnected.`,
      proTip: "Identify the longer LED lead as the anode (+) and the shorter lead as the cathode (-).",
      cameraPreset: { ...DEFAULT_CAMERA_PRESET },
      parts: [piBoardPart, ledBodyPart],
    },
    {
      stepNumber: 2,
      title: `Place ${resistorOhms} Ω Resistor and Wire ${gpioShortPin}`,
      subtitle: "Signal Path · GPIO to Resistor",
      description: `Place the ${resistorOhms} Ω resistor (${resistorId}) and connect ${gpioPinRef} to ${resSignalPinRef} using an orange jumper wire.`,
      proTip: `Verify the jumper is seated firmly on ${gpioPinRef} before proceeding.`,
      cameraPreset: { ...DEFAULT_CAMERA_PRESET },
      parts: [resistorPart, gpioWirePart],
    },
    {
      stepNumber: 3,
      title: "Connect LED Anode and Cathode",
      subtitle: "Output & Ground Return",
      description: `Connect ${resAnodePinRef} to ${ledAnodePinRef} using a yellow jumper wire, and connect ${ledCathodePinRef} to ${gndPinRef} using a black jumper wire.`,
      proTip: "Double-check LED polarity so the cathode connects to GND.",
      cameraPreset: { ...DEFAULT_CAMERA_PRESET },
      parts: [anodeWirePart, gndWirePart],
    },
    {
      stepNumber: 4,
      title: "Multimeter Continuity Check",
      subtitle: "Bench Verification (Power Off)",
      description: `With power off, use a multimeter in continuity mode to confirm a beep between: ${gpioPinRef} to ${resSignalPinRef}, ${resAnodePinRef} to ${ledAnodePinRef}, and ${ledCathodePinRef} to ${gndPinRef}.`,
      proTip: "Only apply power after all three continuity checks beep cleanly.",
      cameraPreset: { ...DEFAULT_CAMERA_PRESET },
      parts: [multimeterProbePart],
    },
  ];
}
