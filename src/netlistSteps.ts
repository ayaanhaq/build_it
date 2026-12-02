/**
 * General Deterministic Netlist-to-SceneStep Derivation (Part 2, Slice 1)
 *
 * Validates every netlist pin reference against parts.json, orders parts by
 * electrical dependency starting from power/ground sources, places unconnected
 * components and the base board in Step 1, creates one step per component with
 * its wires to already-placed parts, and finishes with continuity checks.
 */

import defaultPartsLibrary from "../parts.json" with { type: "json" };
import type { ScenePart, SceneStep } from "./types.ts";

type ScenePaletteColor = ScenePart["color"];

export interface Netlist {
  name: string;
  parts: Record<string, string>;
  values?: Record<string, number>;
  nets: Record<string, string[]>;
}

export interface PartsLibraryPin {
  role?: string;
  v?: number;
  level?: number;
  max_source_ma?: number | string;
  max_sink_ma?: number | string;
  verified?: boolean;
}

export interface PartsLibraryEntry {
  pins?: Record<string, PartsLibraryPin>;
  vf?: number;
  max_ma?: number | string;
  is_sensor?: boolean;
  has_driver_transistor?: boolean;
  has_flyback_diode?: boolean;
  verified?: boolean;
}

export type PartsLibrary = Record<string, PartsLibraryEntry>;

interface Point3D {
  x: number;
  y: number;
  z: number;
}

interface NetWireConnection {
  netName: string;
  fromPin: string;
  toPin: string;
  isGround: boolean;
}

const DEFAULT_CAMERA_PRESET = {
  distance: 28,
  phi: 1.0,
  theta: 0.6,
};

const SIGNAL_WIRE_COLORS: readonly ScenePaletteColor[] = [
  "orange",
  "sun",
  "sky",
  "mint",
  "violet",
  "coral",
  "blue",
];

const LED_COLORS: readonly ScenePaletteColor[] = [
  "red",
  "sun",
  "leaf",
  "blue",
  "orange",
];

/**
 * Returns true if the user prompt is requesting an electronics/circuit build
 * that should go through the Part 2 netlist + checker.py pipeline.
 */
export function isElectronicsNetlistRequest(request: string): boolean {
  const lower = request.toLowerCase();
  return (
    /\b(leds?|raspberry\s*pi|gpio|resistors?|netlist|circuit|pir\s*sensor|ws2812|level\s*shifter)\b/.test(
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
    "For LEDs driven from a 3.3V GPIO pin (16 mA max), place a current-limiting resistor (e.g. 330 ohm) in series between GPIO and each LED anode, and connect each LED cathode to GND.",
    "When multiple LEDs share one GPIO pin through separate resistors, connect the GPIO pin and the first terminal of each resistor on the shared signal net, give each resistor-to-LED-anode pair its own net, and keep total current within the GPIO pin's 16 mA rating.",
  ].join("\n");
}

function splitPinRef(pinRef: string): { partId: string; pinName: string } | null {
  const dotIdx = pinRef.indexOf(".");
  if (dotIdx <= 0 || dotIdx >= pinRef.length - 1) {
    return null;
  }
  return {
    partId: pinRef.slice(0, dotIdx),
    pinName: pinRef.slice(dotIdx + 1),
  };
}

function getPinRole(
  pinRef: string,
  parts: Record<string, string>,
  partsLibrary: PartsLibrary
): string | undefined {
  const parsed = splitPinRef(pinRef);
  if (!parsed) return undefined;
  const ctype = parts[parsed.partId];
  return partsLibrary[ctype]?.pins?.[parsed.pinName]?.role;
}

/**
 * Validates every component type and net pin reference using checker.py's exact
 * reference error rules so invalid/unknown pins always fail closed.
 */
function validateNetlistReferences(
  netlist: Netlist,
  partsLibrary: PartsLibrary
): Set<string> {
  const parts = netlist.parts ?? {};
  const nets = netlist.nets ?? {};
  const validatedPins = new Set<string>();

  for (const [partId, ctype] of Object.entries(parts)) {
    if (!Object.prototype.hasOwnProperty.call(partsLibrary, ctype)) {
      throw new Error(`Unknown part type '${ctype}' for part '${partId}'`);
    }
  }

  for (const [netName, pinList] of Object.entries(nets)) {
    for (const pinRef of pinList) {
      if (!pinRef.includes(".")) {
        throw new Error(`Invalid pin reference '${pinRef}' in net '${netName}'`);
      }
      const dotIdx = pinRef.indexOf(".");
      const partId = pinRef.slice(0, dotIdx);
      const pinName = pinRef.slice(dotIdx + 1);
      if (!Object.prototype.hasOwnProperty.call(parts, partId)) {
        throw new Error(`Unknown part '${partId}' referenced in net '${netName}'`);
      }
      const ctype = parts[partId];
      if (!Object.prototype.hasOwnProperty.call(partsLibrary, ctype)) {
        throw new Error(
          `Unknown part type '${ctype}' for part '${partId}' in net '${netName}'`
        );
      }
      const pins = partsLibrary[ctype]?.pins ?? {};
      if (!Object.prototype.hasOwnProperty.call(pins, pinName)) {
        throw new Error(
          `Part '${partId}' (${ctype}) has no pin '${pinName}' in net '${netName}'`
        );
      }
      validatedPins.add(pinRef);
    }
  }

  return validatedPins;
}

function isBaseBoardCandidate(
  ctype: string,
  entry: PartsLibraryEntry | undefined
): boolean {
  if (/raspberry_pi|arduino|breadboard|esp32|pico|power_supply|battery/i.test(ctype)) {
    return true;
  }
  if (!entry || entry.is_sensor || /relay/i.test(ctype)) {
    return false;
  }
  const roles = Object.values(entry.pins ?? {}).map((p) => p.role);
  return roles.includes("power") || roles.includes("ground") || roles.includes("gpio");
}

function isPowerOrGroundSource(
  partId: string,
  parts: Record<string, string>,
  partsLibrary: PartsLibrary
): boolean {
  const ctype = parts[partId];
  const entry = partsLibrary[ctype];
  if (!entry || entry.is_sensor || /relay/i.test(ctype)) {
    return false;
  }
  const roles = Object.values(entry.pins ?? {}).map((p) => p.role);
  return roles.includes("power") || roles.includes("ground") || roles.includes("gpio");
}

function scoreBaseBoardCandidate(
  partId: string,
  parts: Record<string, string>,
  nets: Record<string, string[]>,
  partsLibrary: PartsLibrary
): number {
  const ctype = parts[partId];
  const entry = partsLibrary[ctype];
  if (!isBaseBoardCandidate(ctype, entry)) {
    return -1;
  }
  let score = 0;
  if (/raspberry_pi|arduino|breadboard|esp32|pico|power_supply|battery/i.test(ctype)) {
    score += 100;
  }
  const usedPowerPins = new Set<string>();
  const usedGroundPins = new Set<string>();
  const usedPins = new Set<string>();
  for (const pinList of Object.values(nets)) {
    for (const pinRef of pinList) {
      const parsed = splitPinRef(pinRef);
      if (!parsed || parsed.partId !== partId) continue;
      usedPins.add(pinRef);
      const role = entry?.pins?.[parsed.pinName]?.role;
      if (role === "power" || role === "gpio") usedPowerPins.add(pinRef);
      if (role === "ground") usedGroundPins.add(pinRef);
    }
  }
  score += usedPowerPins.size * 10 + usedGroundPins.size * 5 + usedPins.size;
  return score;
}

function isNetGroundOnly(
  pinList: string[],
  parts: Record<string, string>,
  partsLibrary: PartsLibrary
): boolean {
  return pinList.some((p) => getPinRole(p, parts, partsLibrary) === "ground");
}

function isActiveSourceRole(role: string | undefined): boolean {
  return role === "power" || role === "gpio" || role === "output" || role === "signal_out";
}

function pickAnchorPin(
  targetPins: string[],
  baseBoardId: string | undefined,
  parts: Record<string, string>,
  partsLibrary: PartsLibrary
): string {
  const ranked = [...targetPins].sort((a, b) => {
    const score = (pinRef: string): number => {
      const parsed = splitPinRef(pinRef);
      const role = getPinRole(pinRef, parts, partsLibrary);
      let s = 0;
      if (isActiveSourceRole(role)) s += 10;
      if (role === "ground") s += 8;
      if (parsed && parsed.partId === baseBoardId) s += 5;
      return s;
    };
    return score(b) - score(a);
  });
  return ranked[0];
}

function formatBaseBoardDisplayName(partId: string, ctype: string): string {
  if (/raspberry_pi_4/i.test(ctype)) return `Raspberry Pi 4 (${partId})`;
  if (/raspberry_pi/i.test(ctype)) return `Raspberry Pi (${partId})`;
  if (/arduino/i.test(ctype)) return `Arduino (${partId})`;
  if (/breadboard/i.test(ctype)) return `Breadboard (${partId})`;
  return `${formatTypeLabel(ctype)} (${partId})`;
}

function formatTypeLabel(ctype: string): string {
  return ctype
    .split("_")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}

function buildComponentScenePart(
  partId: string,
  ctype: string,
  stepNumber: number,
  position: Point3D,
  values: Record<string, number>,
  ledIndex: number
): ScenePart {
  if (/raspberry_pi|arduino|breadboard/i.test(ctype)) {
    const isBreadboard = /breadboard/i.test(ctype);
    const isArduino = /arduino/i.test(ctype);
    return {
      id: `${partId}_board`,
      name: formatBaseBoardDisplayName(partId, ctype),
      primitive: "box",
      dimensions: isBreadboard
        ? { width: 8.2, height: 0.9, depth: 5.5 }
        : isArduino
          ? { width: 6.8, height: 0.5, depth: 5.3 }
          : { width: 8.5, height: 0.5, depth: 5.6 },
      position,
      rotation: { x: 0, y: 0, z: 0 },
      color: isBreadboard ? "cream" : isArduino ? "blue" : "leaf",
      material: isBreadboard ? "abs" : "pcb",
      step: stepNumber,
      qty: 1,
    };
  }

  if (ctype === "resistor") {
    const ohms = values[partId];
    const ohmPrefix = ohms !== undefined ? `${ohms} Ω ` : "";
    return {
      id: `${partId}_body`,
      name: `${ohmPrefix}Resistor (${partId})`,
      primitive: "cylinder",
      dimensions: { radius: 0.15, height: 0.7, radialSegments: 16 },
      position,
      rotation: { x: 0, y: 0, z: 90 },
      color: "tan",
      material: "ceramic",
      step: stepNumber,
      qty: 1,
    };
  }

  if (ctype === "led") {
    return {
      id: `${partId}_body`,
      name: `5mm LED (${partId})`,
      primitive: "cylinder",
      dimensions: { radius: 0.25, height: 0.8, radialSegments: 24 },
      position,
      rotation: { x: 0, y: 0, z: 0 },
      color: LED_COLORS[ledIndex % LED_COLORS.length],
      material: "epoxy",
      step: stepNumber,
      qty: 1,
    };
  }

  if (ctype === "diode") {
    return {
      id: `${partId}_body`,
      name: `Diode (${partId})`,
      primitive: "cylinder",
      dimensions: { radius: 0.16, height: 0.7, radialSegments: 16 },
      position,
      rotation: { x: 0, y: 0, z: 90 },
      color: "ink",
      material: "epoxy",
      step: stepNumber,
      qty: 1,
    };
  }

  if (ctype === "transistor") {
    return {
      id: `${partId}_body`,
      name: `Transistor (${partId})`,
      primitive: "cylinder",
      dimensions: { radius: 0.24, height: 0.6, radialSegments: 16 },
      position,
      rotation: { x: 0, y: 0, z: 0 },
      color: "ink",
      material: "epoxy",
      step: stepNumber,
      qty: 1,
    };
  }

  const isSensor = /sensor|pir/i.test(ctype);
  const isRelay = /relay/i.test(ctype);
  return {
    id: `${partId}_body`,
    name: `${formatTypeLabel(ctype)} (${partId})`,
    primitive: "box",
    dimensions: isRelay
      ? { width: 3.4, height: 1.8, depth: 2.6 }
      : { width: 2.4, height: 0.9, depth: 1.8 },
    position,
    rotation: { x: 0, y: 0, z: 0 },
    color: isSensor ? "mint" : isRelay ? "blue" : "grey",
    material: isSensor ? "pcb" : "abs",
    step: stepNumber,
    qty: 1,
  };
}

function buildWireScenePart(
  wire: NetWireConnection,
  wireIndex: number,
  stepNumber: number,
  fromPos: Point3D,
  toPos: Point3D,
  color: ScenePaletteColor
): ScenePart {
  const zNudge = wire.isGround ? 0.35 : ((wireIndex % 3) - 1) * 0.18;
  const dx = toPos.x - fromPos.x;
  const dz = toPos.z - fromPos.z;
  const dist = Math.max(0.4, Math.hypot(dx, dz));
  const ux = dx / dist;
  const uz = dz / dist;
  const yawDeg = (Math.atan2(uz, -ux) * 180) / Math.PI;
  const wireY = 0.25 + (wireIndex % 3) * 0.08;

  const sanitizeId = (s: string) => s.replace(/[^a-zA-Z0-9_]/g, "_");
  const label = wire.isGround
    ? `Black Jumper Wire (${wire.toPin} → ${wire.fromPin})`
    : `${color.charAt(0).toUpperCase() + color.slice(1)} Jumper Wire (${wire.fromPin} → ${wire.toPin})`;

  return {
    id: `wire_${stepNumber}_${wireIndex}_${sanitizeId(wire.fromPin)}_to_${sanitizeId(wire.toPin)}`,
    name: label,
    primitive: "cylinder",
    dimensions: { radius: 0.06, height: Number(dist.toFixed(3)), radialSegments: 12 },
    position: {
      x: Number(((fromPos.x + toPos.x) / 2).toFixed(3)),
      y: Number(wireY.toFixed(3)),
      z: Number(((fromPos.z + toPos.z) / 2 + zNudge).toFixed(3)),
    },
    rotation: {
      x: 0,
      y: Number(yawDeg.toFixed(2)),
      z: 90,
    },
    color,
    material: "pvc",
    step: stepNumber,
    qty: 1,
  };
}

function formatComponentShortLabel(
  partId: string,
  ctype: string,
  values: Record<string, number>
): string {
  if (ctype === "resistor") {
    const ohms = values[partId];
    return ohms !== undefined ? `${ohms} Ω resistor (${partId})` : `resistor (${partId})`;
  }
  if (ctype === "led") {
    return `LED (${partId})`;
  }
  return `${formatTypeLabel(ctype)} (${partId})`;
}

function formatWirePhrase(wire: NetWireConnection): string {
  return wire.isGround
    ? `${wire.toPin} to ${wire.fromPin}`
    : `${wire.fromPin} to ${wire.toPin}`;
}

/**
 * Deterministically derives assembly and verification SceneStep objects from a
 * netlist validated against parts.json.
 */
export function deriveStepsFromNetlist(
  netlist: Netlist,
  partsLibrary: PartsLibrary = defaultPartsLibrary as PartsLibrary
): SceneStep[] {
  const parts = netlist.parts ?? {};
  const values = netlist.values ?? {};
  const nets = netlist.nets ?? {};

  const validatedPins = validateNetlistReferences(netlist, partsLibrary);
  const allPartIds = Object.keys(parts);
  if (allPartIds.length === 0) {
    throw new Error("Netlist 'parts' must define at least one component.");
  }

  // Determine which components have connections to at least one other component.
  const hasExternalConnection = new Set<string>();
  for (const pinList of Object.values(nets)) {
    const netPartIds = new Set(
      pinList.map((p) => splitPinRef(p)?.partId).filter((id): id is string => Boolean(id))
    );
    if (netPartIds.size > 1) {
      for (const id of netPartIds) {
        hasExternalConnection.add(id);
      }
    }
  }

  const unconnectedPartIds = allPartIds.filter((id) => !hasExternalConnection.has(id));

  // Identify base board (whichever power source the netlist uses: Pi, Arduino, breadboard, etc.)
  let baseBoardId: string | undefined;
  let bestBoardScore = -1;
  for (const partId of allPartIds) {
    const score = scoreBaseBoardCandidate(partId, parts, nets, partsLibrary);
    if (score > bestBoardScore) {
      bestBoardScore = score;
      baseBoardId = partId;
    }
  }
  if (!baseBoardId) {
    baseBoardId = allPartIds.find((id) => hasExternalConnection.has(id)) ?? allPartIds[0];
  }

  const step1PartIds: string[] = [];
  if (baseBoardId) {
    step1PartIds.push(baseBoardId);
  }
  for (const id of unconnectedPartIds) {
    if (!step1PartIds.includes(id)) {
      step1PartIds.push(id);
    }
  }

  // Dependency-order remaining components starting from Step 1 / power & ground sources.
  const placed = new Set<string>(step1PartIds);
  const orderedComponentIds: string[] = [];
  const depthByPart: Record<string, number> = {};
  for (const id of step1PartIds) {
    depthByPart[id] = 0;
  }

  const remaining = allPartIds.filter((id) => !placed.has(id));

  while (orderedComponentIds.length < remaining.length) {
    let chosenId: string | undefined;
    let bestScore = -Infinity;
    let chosenDepth = 1;

    for (const candidateId of remaining) {
      if (placed.has(candidateId)) continue;

      let bestConnectionTier = 0;
      let maxNeighborDepth = 0;
      const isSource = isPowerOrGroundSource(candidateId, parts, partsLibrary);

      for (const pinList of Object.values(nets)) {
        const candidateOnNet = pinList.some(
          (p) => splitPinRef(p)?.partId === candidateId
        );
        if (!candidateOnNet) continue;

        const placedPinsOnNet = pinList.filter((p) => {
          const pId = splitPinRef(p)?.partId;
          return pId !== undefined && placed.has(pId);
        });
        if (placedPinsOnNet.length === 0) continue;

        const hasActivePlacedSource = placedPinsOnNet.some((p) =>
          isActiveSourceRole(getPinRole(p, parts, partsLibrary))
        );
        const groundOnly = isNetGroundOnly(pinList, parts, partsLibrary);

        let tier = 200; // non-ground neighbor connection
        if (hasActivePlacedSource) {
          tier = 300; // directly fed by power / GPIO / output pin
        } else if (groundOnly) {
          tier = 100; // ground-only link to placed parts (prefer active/signal path first)
        }

        if (tier > bestConnectionTier) {
          bestConnectionTier = tier;
        }
        if (!groundOnly) {
          for (const placedPin of placedPinsOnNet) {
            const neighborId = splitPinRef(placedPin)!.partId;
            const neighborDepth = depthByPart[neighborId] ?? 0;
            if (neighborDepth + 1 > maxNeighborDepth) {
              maxNeighborDepth = neighborDepth + 1;
            }
          }
        }
      }

      const score =
        bestConnectionTier > 0
          ? bestConnectionTier + (isSource ? 20 : 0)
          : isSource
            ? 50
            : 10;

      if (score > bestScore) {
        bestScore = score;
        chosenId = candidateId;
        chosenDepth = Math.max(1, maxNeighborDepth || 1);
      }
    }

    if (!chosenId) break;
    orderedComponentIds.push(chosenId);
    placed.add(chosenId);
    depthByPart[chosenId] = chosenDepth;
  }

  // Assign non-overlapping 3D positions grouped by dependency depth.
  const positionByPart: Record<string, Point3D> = {};
  if (baseBoardId) {
    positionByPart[baseBoardId] = { x: -4.5, y: 0.25, z: 0 };
  }
  unconnectedPartIds.forEach((id, idx) => {
    if (id !== baseBoardId) {
      positionByPart[id] = { x: -4.5, y: 0.4, z: 4.4 + idx * 1.4 };
    }
  });

  const partsByDepth = new Map<number, string[]>();
  for (const id of orderedComponentIds) {
    const d = depthByPart[id] ?? 1;
    const list = partsByDepth.get(d) ?? [];
    list.push(id);
    partsByDepth.set(d, list);
  }
  for (const [depth, ids] of partsByDepth.entries()) {
    const x = depth === 1 ? 0.5 : 0.5 + (depth - 1) * 4.0;
    const count = ids.length;
    ids.forEach((id, idx) => {
      const z = count === 1 ? 0 : (idx - (count - 1) / 2) * 2.4;
      const ctype = parts[id];
      const y = ctype === "resistor" ? 0.2 : ctype === "led" ? 0.4 : 0.45;
      positionByPart[id] = { x, y, z };
    });
  }

  // Build steps.
  const steps: SceneStep[] = [];
  let ledCount = 0;

  // Step 1: Base board + all unconnected components.
  const step1Parts: ScenePart[] = [];
  const step1Labels: string[] = [];
  for (const id of step1PartIds) {
    const ctype = parts[id];
    const isLed = ctype === "led";
    step1Parts.push(
      buildComponentScenePart(
        id,
        ctype,
        1,
        positionByPart[id],
        values,
        isLed ? ledCount++ : 0
      )
    );
    if (id === baseBoardId && isBaseBoardCandidate(ctype, partsLibrary[ctype])) {
      step1Labels.push(formatBaseBoardDisplayName(id, ctype));
    } else {
      step1Labels.push(formatComponentShortLabel(id, ctype, values));
    }
  }

  const baseTitle =
    step1PartIds.length === 1 && baseBoardId
      ? `Place ${formatBaseBoardDisplayName(baseBoardId, parts[baseBoardId]).replace(` (${baseBoardId})`, "")}`
      : `Place Base Board and Standalone Components`;

  steps.push({
    stepNumber: 1,
    title: baseTitle,
    subtitle: "Power Off · Base Components",
    description: `Place ${step1Labels.join(", ")} on the workspace with all power disconnected.`,
    proTip: "Verify power is completely disconnected before placing parts or jumper wires.",
    cameraPreset: { ...DEFAULT_CAMERA_PRESET },
    parts: step1Parts,
  });

  // Steps 2..N: One step per component in dependency order with wires to already-placed parts.
  const placedSoFar = new Set<string>(step1PartIds);
  let wireColorCounter = 0;

  for (const partId of orderedComponentIds) {
    const stepNumber = steps.length + 1;
    const ctype = parts[partId];
    const componentPart = buildComponentScenePart(
      partId,
      ctype,
      stepNumber,
      positionByPart[partId],
      values,
      ctype === "led" ? ledCount++ : 0
    );

    const stepWires: NetWireConnection[] = [];
    for (const [netName, pinList] of Object.entries(nets)) {
      const myPins = pinList.filter((p) => splitPinRef(p)?.partId === partId);
      const targetPins = pinList.filter((p) => {
        const owner = splitPinRef(p)?.partId;
        return owner !== undefined && placedSoFar.has(owner);
      });
      if (myPins.length === 0 || targetPins.length === 0) {
        continue;
      }

      const anchorPin = pickAnchorPin(targetPins, baseBoardId, parts, partsLibrary);
      const groundNet = isNetGroundOnly([anchorPin, ...myPins], parts, partsLibrary);
      for (const myPin of myPins) {
        if (!validatedPins.has(anchorPin) || !validatedPins.has(myPin)) {
          throw new Error(`Wire references unverified pin in net '${netName}'`);
        }
        stepWires.push({
          netName,
          fromPin: anchorPin,
          toPin: myPin,
          isGround: groundNet,
        });
      }
    }

    const sceneParts: ScenePart[] = [componentPart];
    const wireDescriptions: string[] = [];

    stepWires.forEach((wire, idx) => {
      const fromPartId = splitPinRef(wire.fromPin)!.partId;
      const toPartId = splitPinRef(wire.toPin)!.partId;
      const wireColor: ScenePaletteColor = wire.isGround
        ? "ink"
        : SIGNAL_WIRE_COLORS[wireColorCounter++ % SIGNAL_WIRE_COLORS.length];

      sceneParts.push(
        buildWireScenePart(
          wire,
          idx,
          stepNumber,
          positionByPart[fromPartId],
          positionByPart[toPartId],
          wireColor
        )
      );

      const phrase = formatWirePhrase(wire);
      wireDescriptions.push(`connect ${phrase} (${wireColor} wire on ${wire.netName})`);
    });

    const shortLabel = formatComponentShortLabel(partId, ctype, values);
    const wireTitlePins = stepWires.map((w) => w.fromPin).filter((v, i, a) => a.indexOf(v) === i);
    const titleSuffix =
      wireTitlePins.length === 1 && stepWires.length === 1
        ? ` and Wire ${wireTitlePins[0].split(".")[1]}`
        : stepWires.length > 0
          ? " and Connect Wires"
          : "";

    const description =
      wireDescriptions.length > 0
        ? `Place the ${shortLabel}, then ${wireDescriptions.join("; ")}.`
        : `Place the ${shortLabel} on the workspace.`;

    steps.push({
      stepNumber,
      title: `Place ${shortLabel.charAt(0).toUpperCase() + shortLabel.slice(1)}${titleSuffix}`,
      subtitle:
        stepWires.length > 0
          ? `Net Connections: ${[...new Set(stepWires.map((w) => w.netName))].join(", ")}`
          : "Component Placement",
      description,
      proTip:
        ctype === "led"
          ? "Confirm LED polarity: anode (+) connects to the resistor/signal side and cathode (-) connects to ground."
          : "Confirm each jumper wire is firmly seated on the exact pin named above.",
      cameraPreset: { ...DEFAULT_CAMERA_PRESET },
      parts: sceneParts,
    });

    placedSoFar.add(partId);
  }

  // Final Continuity Check step covering every net and all verified pins on each net.
  const netEntries = Object.entries(nets);
  if (netEntries.length > 0) {
    const checkStepNumber = steps.length + 1;
    const netSummaries = netEntries.map(([netName, pinList]) => {
      for (const pinRef of pinList) {
        if (!validatedPins.has(pinRef)) {
          throw new Error(`Continuity check references unverified pin '${pinRef}'`);
        }
      }
      return `Net ${netName}: ${pinList.join(" to ")}`;
    });

    const probePart: ScenePart = {
      id: "multimeter_probe",
      name: "Multimeter Continuity Probe",
      primitive: "box",
      dimensions: { width: 1.4, height: 0.4, depth: 0.8 },
      position: { x: 0.5, y: 1.2, z: 2.8 },
      rotation: { x: 0, y: 0, z: 0 },
      color: "sun",
      material: "abs",
      step: checkStepNumber,
      qty: 1,
    };

    steps.push({
      stepNumber: checkStepNumber,
      title: "Multimeter Continuity Check",
      subtitle: "Bench Verification (Power Off)",
      description: `With power off, use a multimeter in continuity mode to verify connections across each net: ${netSummaries.join("; ")}.`,
      proTip: "Only apply power after every net passes continuity verification with no unintended shorts.",
      cameraPreset: { ...DEFAULT_CAMERA_PRESET },
      parts: [probePart],
    });
  }

  return steps;
}
