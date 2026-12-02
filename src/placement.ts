import type {
  AttachFace,
  PartAttachment,
  Scene,
  ScenePart,
  SceneStep,
  Vector3D,
} from "./types.ts";

/**
 * Valid target attachment face names on a parent part.
 */
export const ATTACH_FACES: readonly AttachFace[] = Object.freeze([
  "top",
  "bottom",
  "left",
  "right",
  "front",
  "back",
]);

const VALID_ATTACH_FACE_SET = new Set<string>(ATTACH_FACES);

export interface LocalBoxBounds {
  min: [number, number, number];
  max: [number, number, number];
}

export interface Aabb3D {
  min: [number, number, number];
  max: [number, number, number];
}

export interface PlacementError {
  partId: string;
  targetId?: string;
  face?: string;
  reason: string;
  message: string;
}

export interface SolveStepsResult {
  steps: SceneStep[];
  errors: PlacementError[];
}

export interface SolveSceneResult {
  scene: Scene;
  errors: PlacementError[];
}

function normalizeZero(n: number): number {
  return n === 0 ? 0 : n;
}

function isFiniteNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

function isFiniteVector3D(vec: unknown): vec is Vector3D {
  if (!vec || typeof vec !== "object") {
    return false;
  }
  const v = vec as Partial<Vector3D>;
  return isFiniteNum(v.x) && isFiniteNum(v.y) && isFiniteNum(v.z);
}

/**
 * Formats an attachment or placement error with part ID, target ID, requested face, and reason.
 */
export function formatPlacementError(
  partId: string,
  reason: string,
  targetId?: string,
  face?: string
): string {
  const targetText = targetId ?? "(none)";
  const faceText = face ?? "(none)";
  return `Part '${partId}' attachment failed (target '${targetText}', face '${faceText}'): ${reason}.`;
}

/**
 * Computes unrotated local-space bounding box of a ScenePart matching Three.js geometry builders.
 */
export function getPartLocalBounds(part: ScenePart): LocalBoxBounds | null {
  const dims = part?.dimensions as Record<string, unknown> | undefined;
  if (!dims || typeof dims !== "object") {
    return null;
  }
  const posAbs = (v: unknown): number | undefined =>
    isFiniteNum(v) ? Math.abs(v) : undefined;

  switch (part.primitive) {
    case "box":
    case "bevel": {
      const w = posAbs(dims.width);
      const h = posAbs(dims.height);
      const d = posAbs(dims.depth);
      if (w === undefined || h === undefined || d === undefined) return null;
      return {
        min: [-w / 2, -h / 2, -d / 2],
        max: [w / 2, h / 2, d / 2],
      };
    }
    case "cylinder": {
      const h = posAbs(dims.height);
      const r = Math.max(
        posAbs(dims.radius) ?? 0,
        posAbs(dims.radiusTop) ?? 0,
        posAbs(dims.radiusBottom) ?? 0
      );
      if (h === undefined || r <= 0) return null;
      return {
        min: [-r, -h / 2, -r],
        max: [r, h / 2, r],
      };
    }
    case "lathe": {
      const r = posAbs(dims.radius);
      const h = posAbs(dims.height);
      if (r === undefined || h === undefined) return null;
      return {
        min: [-r, -h / 2, -r],
        max: [r, h / 2, r],
      };
    }
    case "spring": {
      const r = posAbs(dims.radius);
      const h = posAbs(dims.height);
      const wire = posAbs(dims.wireRadius) ?? Math.min((r ?? 0) * 0.1, 1.0);
      if (r === undefined || h === undefined) return null;
      return {
        min: [-(r + wire), -(h / 2 + wire), -(r + wire)],
        max: [r + wire, h / 2 + wire, r + wire],
      };
    }
    case "extrude": {
      const h = isFiniteNum(dims.height) && dims.height > 0 ? dims.height : undefined;
      if (h === undefined || !Array.isArray(dims.profile) || dims.profile.length === 0) {
        return null;
      }
      let minX = Infinity;
      let maxX = -Infinity;
      let minZ = Infinity;
      let maxZ = -Infinity;
      for (const pt of dims.profile) {
        if (!Array.isArray(pt) || pt.length < 2 || !isFiniteNum(pt[0]) || !isFiniteNum(pt[1])) {
          return null;
        }
        if (pt[0] < minX) minX = pt[0];
        if (pt[0] > maxX) maxX = pt[0];
        if (pt[1] < minZ) minZ = pt[1];
        if (pt[1] > maxZ) maxZ = pt[1];
      }
      return {
        min: [minX, 0, minZ],
        max: [maxX, h, maxZ],
      };
    }
    default:
      return null;
  }
}

/**
 * Computes the rotated bounding-box center offset (relative to part.position) and half-extents
 * matching Three.js Euler XYZ rotation order.
 */
export function getRotatedPartExtents(part: ScenePart): {
  localCenterOffset: [number, number, number];
  halfExtents: [number, number, number];
} | null {
  const local = getPartLocalBounds(part);
  if (!local) {
    return null;
  }

  const lc: [number, number, number] = [
    (local.min[0] + local.max[0]) / 2,
    (local.min[1] + local.max[1]) / 2,
    (local.min[2] + local.max[2]) / 2,
  ];
  const half: [number, number, number] = [
    (local.max[0] - local.min[0]) / 2,
    (local.max[1] - local.min[1]) / 2,
    (local.max[2] - local.min[2]) / 2,
  ];

  const degToRad = Math.PI / 180;
  const rot = part.rotation;
  const rx = rot && isFiniteNum(rot.x) ? rot.x * degToRad : 0;
  const ry = rot && isFiniteNum(rot.y) ? rot.y * degToRad : 0;
  const rz = rot && isFiniteNum(rot.z) ? rot.z * degToRad : 0;

  const cx = Math.cos(rx),
    sx = Math.sin(rx);
  const cy = Math.cos(ry),
    sy = Math.sin(ry);
  const cz = Math.cos(rz),
    sz = Math.sin(rz);

  const m11 = cy * cz;
  const m12 = -cy * sz;
  const m13 = sy;
  const m21 = cx * sz + cz * sx * sy;
  const m22 = cx * cz - sx * sy * sz;
  const m23 = -cy * sx;
  const m31 = sx * sz - cx * cz * sy;
  const m32 = cz * sx + cx * sy * sz;
  const m33 = cx * cy;

  return {
    localCenterOffset: [
      m11 * lc[0] + m12 * lc[1] + m13 * lc[2],
      m21 * lc[0] + m22 * lc[1] + m23 * lc[2],
      m31 * lc[0] + m32 * lc[1] + m33 * lc[2],
    ],
    halfExtents: [
      Math.abs(m11) * half[0] + Math.abs(m12) * half[1] + Math.abs(m13) * half[2],
      Math.abs(m21) * half[0] + Math.abs(m22) * half[1] + Math.abs(m23) * half[2],
      Math.abs(m31) * half[0] + Math.abs(m32) * half[1] + Math.abs(m33) * half[2],
    ],
  };
}

/**
 * Computes world-space axis-aligned bounding box for a placed ScenePart.
 */
export function getPartWorldAabb(part: ScenePart): Aabb3D | null {
  if (!isFiniteVector3D(part?.position)) {
    return null;
  }
  const extents = getRotatedPartExtents(part);
  if (!extents) {
    return null;
  }
  const { localCenterOffset, halfExtents } = extents;
  const cx = part.position.x + localCenterOffset[0];
  const cy = part.position.y + localCenterOffset[1];
  const cz = part.position.z + localCenterOffset[2];
  return {
    min: [cx - halfExtents[0], cy - halfExtents[1], cz - halfExtents[2]],
    max: [cx + halfExtents[0], cy + halfExtents[1], cz + halfExtents[2]],
  };
}

/**
 * Computes Euclidean distance between two axis-aligned bounding boxes (0 when touching or overlapping).
 */
export function computeAabbDistance(a: Aabb3D, b: Aabb3D): number {
  const dx = Math.max(0, a.min[0] - b.max[0], b.min[0] - a.max[0]);
  const dy = Math.max(0, a.min[1] - b.max[1], b.min[1] - a.max[1]);
  const dz = Math.max(0, a.min[2] - b.max[2], b.min[2] - a.max[2]);
  return Math.hypot(dx, dy, dz);
}

/**
 * Computes distance along the attach normal axis between the target's attach face
 * and the attached part's opposing face.
 */
export function computeAttachFaceNormalGap(
  attached: Aabb3D,
  target: Aabb3D,
  face: AttachFace
): number {
  switch (face) {
    case "top":
      return Math.abs(attached.min[1] - target.max[1]);
    case "bottom":
      return Math.abs(target.min[1] - attached.max[1]);
    case "left":
      return Math.abs(target.min[0] - attached.max[0]);
    case "right":
      return Math.abs(attached.min[0] - target.max[0]);
    case "front":
      return Math.abs(attached.min[2] - target.max[2]);
    case "back":
      return Math.abs(target.min[2] - attached.max[2]);
  }
}

/**
 * Validates raw PartAttachment metadata fields and returns either parsed fields or a reason string.
 */
export function validateAttachmentSpec(attach: unknown): {
  valid: true;
  to: string;
  face: AttachFace;
  offset: [number, number];
} | {
  valid: false;
  targetId?: string;
  face?: string;
  reason: string;
} {
  if (!attach || typeof attach !== "object" || Array.isArray(attach)) {
    return { valid: false, reason: "attach must be a JSON object with 'to' and 'face'" };
  }
  const rec = attach as Record<string, unknown>;
  const targetId = typeof rec.to === "string" && rec.to.trim() !== "" ? rec.to.trim() : undefined;
  const faceStr = typeof rec.face === "string" ? rec.face : undefined;

  if (!targetId) {
    return {
      valid: false,
      face: faceStr,
      reason: "attach.to must be a non-empty target part ID string",
    };
  }
  if (!faceStr || !VALID_ATTACH_FACE_SET.has(faceStr)) {
    return {
      valid: false,
      targetId,
      face: faceStr,
      reason: `attach.face must be one of ${ATTACH_FACES.join(", ")}`,
    };
  }

  let offset: [number, number] = [0, 0];
  if (rec.offset !== undefined) {
    if (
      !Array.isArray(rec.offset) ||
      rec.offset.length !== 2 ||
      !isFiniteNum(rec.offset[0]) ||
      !isFiniteNum(rec.offset[1])
    ) {
      return {
        valid: false,
        targetId,
        face: faceStr,
        reason: "attach.offset must be a [u, v] array of two finite numbers in cm",
      };
    }
    offset = [rec.offset[0], rec.offset[1]];
  }

  return {
    valid: true,
    to: targetId,
    face: faceStr as AttachFace,
    offset,
  };
}

/**
 * Computes exact part position so its matching face sits flush on targetAabb's attach face
 * plus the in-plane [u, v] offset.
 */
export function computeAttachedPosition(
  part: ScenePart,
  targetAabb: Aabb3D,
  attach: { face: AttachFace; offset: [number, number] }
): Vector3D | null {
  const extents = getRotatedPartExtents(part);
  if (!extents) {
    return null;
  }

  const { localCenterOffset: rc, halfExtents: h } = extents;
  const tc: [number, number, number] = [
    (targetAabb.min[0] + targetAabb.max[0]) / 2,
    (targetAabb.min[1] + targetAabb.max[1]) / 2,
    (targetAabb.min[2] + targetAabb.max[2]) / 2,
  ];
  const [u, v] = attach.offset;

  let cx: number;
  let cy: number;
  let cz: number;

  switch (attach.face) {
    case "top":
      cx = tc[0] + u;
      cy = targetAabb.max[1] + h[1];
      cz = tc[2] + v;
      break;
    case "bottom":
      cx = tc[0] + u;
      cy = targetAabb.min[1] - h[1];
      cz = tc[2] + v;
      break;
    case "left":
      cx = targetAabb.min[0] - h[0];
      cy = tc[1] + v;
      cz = tc[2] + u;
      break;
    case "right":
      cx = targetAabb.max[0] + h[0];
      cy = tc[1] + v;
      cz = tc[2] + u;
      break;
    case "front":
      cx = tc[0] + u;
      cy = tc[1] + v;
      cz = targetAabb.max[2] + h[2];
      break;
    case "back":
      cx = tc[0] + u;
      cy = tc[1] + v;
      cz = targetAabb.min[2] - h[2];
      break;
  }

  return {
    x: normalizeZero(cx - rc[0]),
    y: normalizeZero(cy - rc[1]),
    z: normalizeZero(cz - rc[2]),
  };
}

function detectCycleChain(
  startId: string,
  edges: Map<string, string>
): string[] | null {
  const path: string[] = [startId];
  const visited = new Set<string>([startId]);
  let current: string | undefined = edges.get(startId);

  while (current !== undefined) {
    path.push(current);
    if (current === startId) {
      return path;
    }
    if (visited.has(current)) {
      return path;
    }
    visited.add(current);
    current = edges.get(current);
  }
  return null;
}

/**
 * Resolves `attach` declarations across a sequence of SceneSteps into concrete `position` vectors.
 * Parts are processed in ascending `stepNumber` order; every attached part must reference an
 * earlier resolved part. Cycles, forward references, and unknown IDs are reported as errors.
 */
export function solveStepsAttachments(
  steps: readonly SceneStep[],
  priorParts: readonly ScenePart[] = []
): SolveStepsResult {
  const errors: PlacementError[] = [];
  const clonedSteps: SceneStep[] = steps.map((step) => ({
    ...step,
    parts: Array.isArray(step.parts)
      ? step.parts.map((part) => (part && typeof part === "object" ? { ...part } : part))
      : step.parts,
  }));

  // Order steps ascending by stepNumber (preserving input order for ties)
  const orderedSteps = clonedSteps
    .map((step, index) => ({
      step,
      index,
      stepNumber: isFiniteNum(step?.stepNumber) ? step.stepNumber : index + 1,
    }))
    .sort((a, b) => a.stepNumber - b.stepNumber || a.index - b.index);

  const knownOrder = new Map<string, number>();
  const attachEdges = new Map<string, string>();
  const resolvedById = new Map<string, { part: ScenePart; aabb: Aabb3D }>();

  let nextOrder = 0;
  for (const prior of priorParts) {
    if (!prior || typeof prior.id !== "string" || !prior.id) continue;
    if (!knownOrder.has(prior.id)) {
      knownOrder.set(prior.id, nextOrder++);
    }
    if (prior.attach && typeof prior.attach.to === "string" && !attachEdges.has(prior.id)) {
      attachEdges.set(prior.id, prior.attach.to);
    }
    const aabb = getPartWorldAabb(prior);
    if (aabb && !resolvedById.has(prior.id)) {
      resolvedById.set(prior.id, { part: prior, aabb });
    }
  }

  interface QueuedPart {
    part: ScenePart;
    stepParts: ScenePart[];
    partIndex: number;
    order: number;
  }
  const queue: QueuedPart[] = [];

  for (const entry of orderedSteps) {
    const step = entry.step;
    if (!step || !Array.isArray(step.parts)) continue;
    for (let i = 0; i < step.parts.length; i++) {
      const part = step.parts[i];
      if (!part || typeof part !== "object") continue;
      const order = nextOrder++;
      if (typeof part.id === "string" && part.id && !knownOrder.has(part.id)) {
        knownOrder.set(part.id, order);
      }
      if (part.attach && typeof part.attach.to === "string" && typeof part.id === "string" && part.id) {
        attachEdges.set(part.id, part.attach.to);
      }
      queue.push({ part, stepParts: step.parts, partIndex: i, order });
    }
  }

  for (const item of queue) {
    const part = item.part;
    const partId = typeof part.id === "string" && part.id ? part.id : `part_${item.partIndex}`;

    if (part.attach !== undefined) {
      const parsed = validateAttachmentSpec(part.attach);
      if (!parsed.valid) {
        errors.push({
          partId,
          targetId: parsed.targetId,
          face: parsed.face,
          reason: parsed.reason,
          message: formatPlacementError(partId, parsed.reason, parsed.targetId, parsed.face),
        });
        continue;
      }

      const cycleChain = part.id ? detectCycleChain(part.id, attachEdges) : null;
      if (cycleChain) {
        const reason = `attachment cycle detected (${cycleChain.join(" -> ")})`;
        errors.push({
          partId,
          targetId: parsed.to,
          face: parsed.face,
          reason,
          message: formatPlacementError(partId, reason, parsed.to, parsed.face),
        });
        continue;
      }

      const targetOrder = knownOrder.get(parsed.to);
      if (targetOrder === undefined) {
        const reason = `unknown target part ID '${parsed.to}'`;
        errors.push({
          partId,
          targetId: parsed.to,
          face: parsed.face,
          reason,
          message: formatPlacementError(partId, reason, parsed.to, parsed.face),
        });
        continue;
      }

      if (targetOrder >= item.order) {
        const reason = `target part '${parsed.to}' is not an earlier part in assembly step order`;
        errors.push({
          partId,
          targetId: parsed.to,
          face: parsed.face,
          reason,
          message: formatPlacementError(partId, reason, parsed.to, parsed.face),
        });
        continue;
      }

      const targetEntry = resolvedById.get(parsed.to);
      if (!targetEntry) {
        const reason = `target part '${parsed.to}' has no resolved placement bounds`;
        errors.push({
          partId,
          targetId: parsed.to,
          face: parsed.face,
          reason,
          message: formatPlacementError(partId, reason, parsed.to, parsed.face),
        });
        continue;
      }

      const solvedPos = computeAttachedPosition(part, targetEntry.aabb, {
        face: parsed.face,
        offset: parsed.offset,
      });
      if (!solvedPos) {
        const reason = "invalid or non-finite part dimensions";
        errors.push({
          partId,
          targetId: parsed.to,
          face: parsed.face,
          reason,
          message: formatPlacementError(partId, reason, parsed.to, parsed.face),
        });
        continue;
      }

      const updatedPart: ScenePart = {
        ...part,
        attach: {
          to: parsed.to,
          face: parsed.face,
          ...(part.attach && (part.attach as PartAttachment).offset !== undefined
            ? { offset: parsed.offset }
            : {}),
        },
        position: solvedPos,
      };
      item.stepParts[item.partIndex] = updatedPart;
      const aabb = getPartWorldAabb(updatedPart);
      if (aabb && typeof updatedPart.id === "string" && updatedPart.id) {
        resolvedById.set(updatedPart.id, { part: updatedPart, aabb });
      }
      continue;
    }

    // Absolute-position part
    const aabb = getPartWorldAabb(part);
    if (aabb && typeof part.id === "string" && part.id && !resolvedById.has(part.id)) {
      resolvedById.set(part.id, { part, aabb });
    }
  }

  return { steps: clonedSteps, errors };
}

/**
 * Resolves all `attach` relationships in a full Scene into absolute `position` coordinates.
 */
export function solveSceneAttachments(scene: Scene): SolveSceneResult {
  if (!scene || typeof scene !== "object" || !Array.isArray(scene.steps)) {
    return { scene, errors: [] };
  }
  const { steps, errors } = solveStepsAttachments(scene.steps);
  return {
    scene: {
      ...scene,
      steps,
    },
    errors,
  };
}
