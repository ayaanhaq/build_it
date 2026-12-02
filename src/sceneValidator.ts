/**
 * 3D Scene and Step Validator
 *
 * Standalone, deterministic validation engine for 3D build scenes and individual steps.
 * Independent of DOM, Three.js, or browser APIs (Worker-compatible).
 */

import type {
  BoxDimensions,
  Scene,
  ScenePart,
  ScenePrimitiveType,
  SceneStep,
} from "./types.ts";
import {
  computeAabbDistance,
  computeAttachFaceNormalGap,
  formatPlacementError,
  getPartWorldAabb,
  solveStepsAttachments,
  validateAttachmentSpec,
  type Aabb3D,
} from "./placement.ts";

export const FIT_TOLERANCE_CM = 0.5;
export const FIT_TOLERANCE_MM = 5.0;

/**
 * Returns the maximum permitted contact gap in the active coordinate unit
 * (0.5 cm in viewer units, or 5.0 mm in millimeter coordinates).
 */
export function getFitTolerance(unitLabel: string = "mm"): number {
  return unitLabel === "cm" ? FIT_TOLERANCE_CM : FIT_TOLERANCE_MM;
}

export interface DimensionBound {
  min: number;
  max: number;
}

/**
 * Millimeter boundary definitions for each primitive geometry type.
 */
export const PRIMITIVE_BOUNDS: Record<ScenePrimitiveType, Record<string, DimensionBound>> = {
  box: {
    width: { min: 0.1, max: 5000.0 },
    height: { min: 0.1, max: 5000.0 },
    depth: { min: 0.1, max: 5000.0 },
  },
  cylinder: {
    height: { min: 0.1, max: 5000.0 },
    radius: { min: 0.1, max: 2500.0 },
    radiusTop: { min: 0.1, max: 2500.0 },
    radiusBottom: { min: 0.1, max: 2500.0 },
    radialSegments: { min: 3, max: 128 },
  },
  lathe: {
    radius: { min: 0.1, max: 2500.0 },
    height: { min: 0.1, max: 5000.0 },
    segments: { min: 3, max: 128 },
  },
  bevel: {
    width: { min: 0.1, max: 5000.0 },
    height: { min: 0.1, max: 5000.0 },
    depth: { min: 0.1, max: 5000.0 },
    bevelSize: { min: 0.0, max: 100.0 },
    bevelThickness: { min: 0.0, max: 100.0 },
  },
  spring: {
    radius: { min: 0.5, max: 1000.0 },
    height: { min: 1.0, max: 3000.0 },
    coils: { min: 1, max: 100 },
    wireRadius: { min: 0.1, max: 100.0 },
  },
  extrude: {
    height: { min: 0.1, max: 5000.0 },
    width: { min: 0.1, max: 5000.0 },
    depth: { min: 0.1, max: 5000.0 },
  },
};

/**
 * Hard safety limits for scenes and individual steps.
 */
export const MAX_PARTS_PER_SCENE = 500;
export const MAX_VERTICES_PER_SCENE = 100000;
export const MAX_VERTICES_PER_STEP = 50000;
export const MIN_EXTRUDE_PROFILE_POINTS = 3;
export const MAX_EXTRUDE_PROFILE_POINTS = 64;

export const VALID_PRIMITIVES: readonly ScenePrimitiveType[] = [
  "box",
  "cylinder",
  "lathe",
  "bevel",
  "spring",
  "extrude",
];

/**
 * Documented per-primitive vertex estimates.
 */
export function estimatePartVertices(primitive: ScenePrimitiveType, dimensions: Record<string, any>): number {
  switch (primitive) {
    case "box":
      return 24; // 6 faces * 4 vertices (unshared faceted normals)
    case "cylinder": {
      const seg = typeof dimensions.radialSegments === "number" && Number.isFinite(dimensions.radialSegments)
        ? dimensions.radialSegments
        : 24;
      return seg * 4 + 2; // Side quad vertices + top/bottom cap centers
    }
    case "lathe": {
      const seg = typeof dimensions.segments === "number" && Number.isFinite(dimensions.segments)
        ? dimensions.segments
        : 24;
      return seg * 12; // Profile sample points * radial segments
    }
    case "bevel":
      return 48; // Box base vertices + chamfer facets
    case "spring": {
      const coils = typeof dimensions.coils === "number" && Number.isFinite(dimensions.coils)
        ? dimensions.coils
        : 5;
      return coils * 32 * 8; // Coils * radial subdivisions * tube rings
    }
    case "extrude": {
      const pts = Array.isArray(dimensions.profile) ? dimensions.profile.length : 4;
      return pts * 6; // Top/bottom cap triangles + side quads
    }
    default:
      return 0;
  }
}

function cross2D(
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number]
): number {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function pointOnSegment2D(
  a: readonly [number, number],
  b: readonly [number, number],
  p: readonly [number, number],
  eps: number = 1e-9
): boolean {
  return (
    p[0] >= Math.min(a[0], b[0]) - eps &&
    p[0] <= Math.max(a[0], b[0]) + eps &&
    p[1] >= Math.min(a[1], b[1]) - eps &&
    p[1] <= Math.max(a[1], b[1]) + eps
  );
}

function segmentsIntersect2D(
  a: readonly [number, number],
  b: readonly [number, number],
  c: readonly [number, number],
  d: readonly [number, number]
): boolean {
  const eps = 1e-9;
  if (
    Math.max(a[0], b[0]) < Math.min(c[0], d[0]) - eps ||
    Math.max(c[0], d[0]) < Math.min(a[0], b[0]) - eps ||
    Math.max(a[1], b[1]) < Math.min(c[1], d[1]) - eps ||
    Math.max(c[1], d[1]) < Math.min(a[1], b[1]) - eps
  ) {
    return false;
  }

  const lenAB = Math.hypot(b[0] - a[0], b[1] - a[1]);
  const lenCD = Math.hypot(d[0] - c[0], d[1] - c[1]);
  const tol = 1e-9 * Math.max(1, lenAB, lenCD);

  const o1 = cross2D(a, b, c);
  const o2 = cross2D(a, b, d);
  const o3 = cross2D(c, d, a);
  const o4 = cross2D(c, d, b);

  if (
    ((o1 > tol && o2 < -tol) || (o1 < -tol && o2 > tol)) &&
    ((o3 > tol && o4 < -tol) || (o3 < -tol && o4 > tol))
  ) {
    return true;
  }

  if (Math.abs(o1) <= tol && pointOnSegment2D(a, b, c, eps)) return true;
  if (Math.abs(o2) <= tol && pointOnSegment2D(a, b, d, eps)) return true;
  if (Math.abs(o3) <= tol && pointOnSegment2D(c, d, a, eps)) return true;
  if (Math.abs(o4) <= tol && pointOnSegment2D(c, d, b, eps)) return true;

  return false;
}

/**
 * Computes unsigned polygon area via the shoelace formula.
 */
export function computePolygonArea(profile: readonly [number, number][]): number {
  let sum = 0;
  const n = profile.length;
  for (let i = 0; i < n; i++) {
    const [x1, y1] = profile[i];
    const [x2, y2] = profile[(i + 1) % n];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.abs(sum) / 2;
}

/**
 * Returns true if the implicitly closed 2D polygon self-intersects
 * (non-adjacent edges cross/touch or adjacent edges fold back 180 degrees).
 */
export function isPolygonSelfIntersecting(profile: readonly [number, number][]): boolean {
  const n = profile.length;
  if (n < 3) return false;

  // Adjacent edge 180-degree fold-back check
  for (let i = 0; i < n; i++) {
    const a = profile[i];
    const b = profile[(i + 1) % n];
    const c = profile[(i + 2) % n];
    const v1x = b[0] - a[0];
    const v1y = b[1] - a[1];
    const v2x = c[0] - b[0];
    const v2y = c[1] - b[1];
    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    const tol = 1e-9 * Math.max(1, len1, len2);
    const cross = v1x * v2y - v1y * v2x;
    const dot = v1x * v2x + v1y * v2y;
    if (Math.abs(cross) <= tol && dot < -1e-12) {
      return true;
    }
  }

  // Non-adjacent edge intersection check
  for (let i = 0; i < n; i++) {
    const a = profile[i];
    const b = profile[(i + 1) % n];
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue; // adjacent across wrap-around
      const c = profile[j];
      const d = profile[(j + 1) % n];
      if (segmentsIntersect2D(a, b, c, d)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Check if a number is finite and non-NaN.
 */
export function isFiniteNumber(val: unknown): val is number {
  return typeof val === "number" && Number.isFinite(val);
}

/**
 * Validates dimensions of a single part against canonical PRIMITIVE_BOUNDS.
 * Appends diagnostic error strings into errors array.
 */
export function validatePartDimensions(
  part: ScenePart,
  partRef: string,
  errors: string[],
  boundsTable: Record<string, Record<string, DimensionBound>> = PRIMITIVE_BOUNDS,
  unitLabel: string = "mm"
): void {
  const primitive = part.primitive;
  const dims = part.dimensions && typeof part.dimensions === "object" ? part.dimensions : null;

  if (!dims) {
    errors.push(`${partRef}: missing required dimensions object.`);
    return;
  }

  const bounds = boundsTable[primitive] ?? PRIMITIVE_BOUNDS[primitive];

  if (primitive === "box" || primitive === "bevel") {
    for (const requiredKey of ["width", "height", "depth"] as const) {
      const val = (dims as any)[requiredKey];
      if (val === undefined || val === null) {
        errors.push(`${partRef}: primitive '${primitive}' missing required dimension '${requiredKey}'.`);
      } else if (!isFiniteNumber(val)) {
        errors.push(`${partRef}: dimension '${requiredKey}' must be a finite number, received ${val}.`);
      } else {
        const bound = bounds[requiredKey];
        if (bound && (val < bound.min || val > bound.max)) {
          errors.push(
            `${partRef}: dimension '${requiredKey}' (${val} ${unitLabel}) is outside bounds [${bound.min}, ${bound.max}] ${unitLabel} for primitive '${primitive}'.`
          );
        }
      }
    }

    if (primitive === "bevel") {
      for (const optionalKey of ["bevelSize", "bevelThickness"] as const) {
        const val = (dims as any)[optionalKey];
        if (val !== undefined && val !== null) {
          if (!isFiniteNumber(val)) {
            errors.push(`${partRef}: dimension '${optionalKey}' must be a finite number, received ${val}.`);
          } else {
            const bound = bounds[optionalKey];
            if (bound && (val < bound.min || val > bound.max)) {
              errors.push(
                `${partRef}: dimension '${optionalKey}' (${val} ${unitLabel}) is outside bounds [${bound.min}, ${bound.max}] ${unitLabel} for primitive '${primitive}'.`
              );
            }
          }
        }
      }
    }
  } else if (primitive === "cylinder") {
    const height = (dims as any).height;
    if (height === undefined || height === null) {
      errors.push(`${partRef}: primitive 'cylinder' missing required dimension 'height'.`);
    } else if (!isFiniteNumber(height)) {
      errors.push(`${partRef}: dimension 'height' must be a finite number, received ${height}.`);
    } else {
      const bound = bounds.height;
      if (height < bound.min || height > bound.max) {
        errors.push(
          `${partRef}: dimension 'height' (${height} ${unitLabel}) is outside bounds [${bound.min}, ${bound.max}] ${unitLabel} for primitive 'cylinder'.`
        );
      }
    }

    const hasRadius = (dims as any).radius !== undefined;
    const hasTopBottom = (dims as any).radiusTop !== undefined || (dims as any).radiusBottom !== undefined;

    if (!hasRadius && !hasTopBottom) {
      errors.push(
        `${partRef}: primitive 'cylinder' requires 'radius' or 'radiusTop'/'radiusBottom'.`
      );
    }

    for (const rKey of ["radius", "radiusTop", "radiusBottom"] as const) {
      const val = (dims as any)[rKey];
      if (val !== undefined && val !== null) {
        if (!isFiniteNumber(val)) {
          errors.push(`${partRef}: dimension '${rKey}' must be a finite number, received ${val}.`);
        } else {
          const bound = bounds[rKey];
          if (bound && (val < bound.min || val > bound.max)) {
            errors.push(
              `${partRef}: dimension '${rKey}' (${val} ${unitLabel}) is outside bounds [${bound.min}, ${bound.max}] ${unitLabel} for primitive 'cylinder'.`
            );
          }
        }
      }
    }

    const segments = (dims as any).radialSegments;
    if (segments !== undefined && segments !== null) {
      if (!isFiniteNumber(segments)) {
        errors.push(`${partRef}: dimension 'radialSegments' must be a finite number, received ${segments}.`);
      } else {
        const bound = bounds.radialSegments;
        if (segments < bound.min || segments > bound.max) {
          errors.push(
            `${partRef}: dimension 'radialSegments' (${segments}) is outside bounds [${bound.min}, ${bound.max}] for primitive 'cylinder'.`
          );
        }
      }
    }
  } else if (primitive === "lathe") {
    for (const reqKey of ["radius", "height"] as const) {
      const val = (dims as any)[reqKey];
      if (val === undefined || val === null) {
        errors.push(`${partRef}: primitive 'lathe' missing required dimension '${reqKey}'.`);
      } else if (!isFiniteNumber(val)) {
        errors.push(`${partRef}: dimension '${reqKey}' must be a finite number, received ${val}.`);
      } else {
        const bound = bounds[reqKey];
        if (bound && (val < bound.min || val > bound.max)) {
          errors.push(
            `${partRef}: dimension '${reqKey}' (${val} ${unitLabel}) is outside bounds [${bound.min}, ${bound.max}] ${unitLabel} for primitive 'lathe'.`
          );
        }
      }
    }
    const seg = (dims as any).segments;
    if (seg !== undefined && seg !== null) {
      if (!isFiniteNumber(seg)) {
        errors.push(`${partRef}: dimension 'segments' must be a finite number, received ${seg}.`);
      } else {
        const bound = bounds.segments;
        if (seg < bound.min || seg > bound.max) {
          errors.push(
            `${partRef}: dimension 'segments' (${seg}) is outside bounds [${bound.min}, ${bound.max}] for primitive 'lathe'.`
          );
        }
      }
    }
  } else if (primitive === "spring") {
    for (const reqKey of ["radius", "height"] as const) {
      const val = (dims as any)[reqKey];
      if (val === undefined || val === null) {
        errors.push(`${partRef}: primitive 'spring' missing required dimension '${reqKey}'.`);
      } else if (!isFiniteNumber(val)) {
        errors.push(`${partRef}: dimension '${reqKey}' must be a finite number, received ${val}.`);
      } else {
        const bound = bounds[reqKey];
        if (bound && (val < bound.min || val > bound.max)) {
          errors.push(
            `${partRef}: dimension '${reqKey}' (${val} ${unitLabel}) is outside bounds [${bound.min}, ${bound.max}] ${unitLabel} for primitive 'spring'.`
          );
        }
      }
    }
    const coils = (dims as any).coils;
    if (coils !== undefined && coils !== null) {
      if (!isFiniteNumber(coils)) {
        errors.push(`${partRef}: dimension 'coils' must be a finite number, received ${coils}.`);
      } else {
        const bound = bounds.coils;
        if (coils < bound.min || coils > bound.max) {
          errors.push(
            `${partRef}: dimension 'coils' (${coils}) is outside bounds [${bound.min}, ${bound.max}] for primitive 'spring'.`
          );
        }
      }
    }
    const wire = (dims as any).wireRadius;
    if (wire !== undefined && wire !== null) {
      if (!isFiniteNumber(wire)) {
        errors.push(`${partRef}: dimension 'wireRadius' must be a finite number, received ${wire}.`);
      } else {
        const bound = bounds.wireRadius;
        if (wire < bound.min || wire > bound.max) {
          errors.push(
            `${partRef}: dimension 'wireRadius' (${wire} ${unitLabel}) is outside bounds [${bound.min}, ${bound.max}] ${unitLabel} for primitive 'spring'.`
          );
        }
      }
    }
  } else if (primitive === "extrude") {
    const height = (dims as any).height;
    if (height === undefined || height === null) {
      errors.push(`${partRef}: primitive 'extrude' missing required dimension 'height'.`);
    } else if (!isFiniteNumber(height)) {
      errors.push(`${partRef}: dimension 'height' must be a finite number, received ${height}.`);
    } else {
      const hBound = bounds.height;
      if (hBound && (height < hBound.min || height > hBound.max)) {
        errors.push(
          `${partRef}: dimension 'height' (${height} ${unitLabel}) is outside bounds [${hBound.min}, ${hBound.max}] ${unitLabel} for primitive 'extrude'.`
        );
      }
    }

    const rawProfile = (dims as any).profile;
    if (!Array.isArray(rawProfile)) {
      errors.push(`${partRef}: primitive 'extrude' missing required array dimension 'profile'.`);
      return;
    }

    if (rawProfile.length < MIN_EXTRUDE_PROFILE_POINTS) {
      errors.push(
        `${partRef}: primitive 'extrude' profile requires at least ${MIN_EXTRUDE_PROFILE_POINTS} points, received ${rawProfile.length}.`
      );
      return;
    }

    if (rawProfile.length > MAX_EXTRUDE_PROFILE_POINTS) {
      errors.push(
        `${partRef}: primitive 'extrude' profile exceeds maximum of ${MAX_EXTRUDE_PROFILE_POINTS} points, received ${rawProfile.length}.`
      );
      return;
    }

    const pts: [number, number][] = [];
    let coordsValid = true;
    for (let i = 0; i < rawProfile.length; i++) {
      const pt = rawProfile[i];
      if (!Array.isArray(pt) || pt.length !== 2) {
        errors.push(
          `${partRef}: primitive 'extrude' profile[${i}] must be a 2-element coordinate [x, y].`
        );
        coordsValid = false;
        continue;
      }
      if (!isFiniteNumber(pt[0]) || !isFiniteNumber(pt[1])) {
        errors.push(
          `${partRef}: non-finite coordinate in extrude profile[${i}] (${pt[0]}, ${pt[1]}).`
        );
        coordsValid = false;
        continue;
      }
      pts.push([pt[0], pt[1]]);
    }

    if (!coordsValid) {
      return;
    }

    const n = pts.length;
    if (
      Math.abs(pts[0][0] - pts[n - 1][0]) <= 1e-9 &&
      Math.abs(pts[0][1] - pts[n - 1][1]) <= 1e-9
    ) {
      errors.push(
        `${partRef}: primitive 'extrude' profile must be closed implicitly (do not repeat the first point).`
      );
    } else {
      for (let i = 0; i < n - 1; i++) {
        if (
          Math.abs(pts[i][0] - pts[i + 1][0]) <= 1e-9 &&
          Math.abs(pts[i][1] - pts[i + 1][1]) <= 1e-9
        ) {
          errors.push(
            `${partRef}: primitive 'extrude' profile contains duplicate consecutive points at index ${i} and ${i + 1}.`
          );
          break;
        }
      }
    }

    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const [x, y] of pts) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const profileWidth = maxX - minX;
    const profileDepth = maxY - minY;

    const widthBound = bounds.width;
    if (widthBound && (profileWidth < widthBound.min || profileWidth > widthBound.max)) {
      errors.push(
        `${partRef}: dimension 'profile width' (${profileWidth} ${unitLabel}) is outside bounds [${widthBound.min}, ${widthBound.max}] ${unitLabel} for primitive 'extrude'.`
      );
    }
    const depthBound = bounds.depth;
    if (depthBound && (profileDepth < depthBound.min || profileDepth > depthBound.max)) {
      errors.push(
        `${partRef}: dimension 'profile depth' (${profileDepth} ${unitLabel}) is outside bounds [${depthBound.min}, ${depthBound.max}] ${unitLabel} for primitive 'extrude'.`
      );
    }

    const area = computePolygonArea(pts);
    if (area <= 1e-9) {
      errors.push(
        `${partRef}: primitive 'extrude' profile polygon has zero area (collinear or degenerate).`
      );
    }

    if (isPolygonSelfIntersecting(pts)) {
      errors.push(
        `${partRef}: primitive 'extrude' profile polygon is self-intersecting.`
      );
    }
  }
}

/**
 * Validates rotation and placement vectors (`position` or `attach`) of a single part.
 * Appends diagnostic error strings into errors array and returns true if an attach spec itself failed.
 */
export function validatePartVectors(
  part: ScenePart,
  partRef: string,
  errors: string[]
): boolean {
  const rot = (part as any).rotation;
  if (!rot || typeof rot !== "object") {
    errors.push(`${partRef}: missing required rotation vector.`);
  } else {
    for (const axis of ["x", "y", "z"] as const) {
      const val = rot[axis];
      if (!isFiniteNumber(val)) {
        errors.push(`${partRef}: non-finite number in rotation.${axis} (${val}).`);
      }
    }
  }

  let attachInvalid = false;
  const hasAttach = (part as any).attach !== undefined;
  const pos = (part as any).position;

  if (hasAttach) {
    const parsed = validateAttachmentSpec((part as any).attach);
    if (!parsed.valid) {
      attachInvalid = true;
      const partId = typeof part.id === "string" && part.id ? part.id : partRef;
      errors.push(
        formatPlacementError(partId, parsed.reason, parsed.targetId, parsed.face)
      );
    }
    if (pos !== undefined) {
      if (!pos || typeof pos !== "object") {
        errors.push(`${partRef}: missing required position vector.`);
      } else {
        for (const axis of ["x", "y", "z"] as const) {
          const val = pos[axis];
          if (!isFiniteNumber(val)) {
            errors.push(`${partRef}: non-finite number in position.${axis} (${val}).`);
          }
        }
      }
    }
  } else if (!pos || typeof pos !== "object") {
    errors.push(`${partRef}: missing required position vector.`);
  } else {
    for (const axis of ["x", "y", "z"] as const) {
      const val = pos[axis];
      if (!isFiniteNumber(val)) {
        errors.push(`${partRef}: non-finite number in position.${axis} (${val}).`);
      }
    }
  }

  return attachInvalid;
}

/**
 * Checks physical contact / fit constraints for all resolved parts in a single step
 * against earlier resolved parts and sibling parts within the step.
 */
export function checkStepFit(
  step: SceneStep,
  priorParts: readonly ScenePart[],
  options: {
    isBaseStep: boolean;
    unitLabel?: string;
    skipPartIds?: ReadonlySet<string>;
  }
): string[] {
  const errors: string[] = [];
  if (!step || !Array.isArray(step.parts)) {
    return errors;
  }

  const unitLabel = options.unitLabel ?? "mm";
  const tolerance = getFitTolerance(unitLabel);
  const stepParts = step.parts.filter((p) => p && typeof p === "object");

  const resolvedMap = new Map<string, Aabb3D>();
  const earlierAndStepBoxes: Array<{ id: string; aabb: Aabb3D }> = [];

  for (const p of priorParts) {
    if (!p || typeof p !== "object") continue;
    const aabb = getPartWorldAabb(p);
    if (aabb && typeof p.id === "string" && p.id) {
      resolvedMap.set(p.id, aabb);
      earlierAndStepBoxes.push({ id: p.id, aabb });
    }
  }

  const stepPartBoxes = stepParts.map((p) => ({
    part: p,
    aabb: getPartWorldAabb(p),
  }));
  for (const entry of stepPartBoxes) {
    if (entry.aabb && typeof entry.part.id === "string" && entry.part.id) {
      if (!resolvedMap.has(entry.part.id)) {
        resolvedMap.set(entry.part.id, entry.aabb);
      }
      earlierAndStepBoxes.push({ id: entry.part.id, aabb: entry.aabb });
    }
  }

  for (const { part, aabb } of stepPartBoxes) {
    const partId = typeof part.id === "string" && part.id ? part.id : "unnamed";
    if (options.skipPartIds?.has(partId) || !aabb) {
      continue;
    }

    if (part.attach !== undefined) {
      const parsed = validateAttachmentSpec(part.attach);
      if (!parsed.valid) {
        continue;
      }
      const targetAabb = resolvedMap.get(parsed.to);
      if (!targetAabb) {
        continue;
      }
      const normalGap = computeAttachFaceNormalGap(aabb, targetAabb, parsed.face);
      if (normalGap > tolerance + 1e-6) {
        errors.push(
          formatPlacementError(
            partId,
            `attached face separation is ${Number(normalGap.toFixed(3))} ${unitLabel} (exceeds ${tolerance} ${unitLabel} tolerance)`,
            parsed.to,
            parsed.face
          )
        );
        continue;
      }
      const totalGap = computeAabbDistance(aabb, targetAabb);
      if (totalGap > tolerance + 1e-6) {
        errors.push(
          formatPlacementError(
            partId,
            `attached part does not touch target face footprint (gap ${Number(totalGap.toFixed(3))} ${unitLabel} exceeds ${tolerance} ${unitLabel} tolerance)`,
            parsed.to,
            parsed.face
          )
        );
      }
      continue;
    }

    // Absolute-position part outside the first step's base set must touch at least one part
    if (!options.isBaseStep) {
      let minDist = Infinity;
      let nearestId: string | undefined;
      for (const other of earlierAndStepBoxes) {
        if (other.id === partId) continue;
        const d = computeAabbDistance(aabb, other.aabb);
        if (d < minDist) {
          minDist = d;
          nearestId = other.id;
        }
      }
      if (!nearestId || minDist > tolerance + 1e-6) {
        const distLabel = Number.isFinite(minDist)
          ? `${Number(minDist.toFixed(3))} ${unitLabel} from nearest part`
          : "no other parts in assembly";
        errors.push(
          formatPlacementError(
            partId,
            `absolute-position part outside first step base set touches no other part (${distLabel}, exceeds ${tolerance} ${unitLabel} tolerance); use 'attach' instead`,
            nearestId,
            "(none)"
          )
        );
      }
    }
  }

  return errors;
}

/**
 * Solves attachments (if any) across a full Scene and runs fit checks on every step.
 */
export function checkSceneFit(
  scene: Scene,
  options: { unitLabel?: string } = {}
): string[] {
  if (!scene || typeof scene !== "object" || !Array.isArray(scene.steps) || scene.steps.length === 0) {
    return [];
  }
  const unitLabel = options.unitLabel ?? "mm";
  const solved = solveStepsAttachments(scene.steps);
  const errors = solved.errors.map((e) => e.message);
  const failedAttachIds = new Set(solved.errors.map((e) => e.partId));

  const finiteNums = solved.steps
    .map((s) => s?.stepNumber)
    .filter((n): n is number => isFiniteNumber(n));
  const minStepNum = finiteNums.length > 0 ? Math.min(...finiteNums) : 1;

  const priorParts: ScenePart[] = [];
  for (const step of solved.steps) {
    if (!step || typeof step !== "object") continue;
    const isBaseStep = isFiniteNumber(step.stepNumber)
      ? step.stepNumber === minStepNum
      : priorParts.length === 0;
    errors.push(
      ...checkStepFit(step, priorParts, {
        isBaseStep,
        unitLabel,
        skipPartIds: failedAttachIds,
      })
    );
    if (Array.isArray(step.parts)) {
      for (const p of step.parts) {
        if (p && typeof p === "object") {
          priorParts.push(p);
        }
      }
    }
  }

  return errors;
}

export interface ValidationTimingStats {
  checkerMs: number;
  fitCheckMs: number;
  solverMs: number;
}

/**
 * Context provided when validating a single SceneStep.
 */
export interface StepValidationContext {
  /**
   * Optional mutable timing accumulator for checker, fit check, and solver durations.
   */
  timing?: ValidationTimingStats;
  /**
   * Set of part IDs already defined in earlier steps of the build.
   * Duplicate IDs will be flagged against this set, and valid parts from this step will be added.
   */
  seenPartIds?: Set<string>;
  /**
   * Resolved parts from earlier steps, used to solve `attach` targets and run fit checks.
   */
  priorParts?: readonly ScenePart[];
  /**
   * Explicit override indicating whether this step is step 1's base set.
   */
  isBaseStep?: boolean;
  /**
   * Internal flag used by validateScene when full-scene attachment solving already ran.
   */
  skipAttachmentSolve?: boolean;
  /**
   * Valid step numbers known to exist across the full build or scene.
   * If omitted, part.step is checked against step.stepNumber.
   */
  validStepNumbers?: Set<number>;
  /**
   * Maximum estimated vertices allowed for this step alone.
   * Defaults to MAX_VERTICES_PER_STEP (50,000).
   */
  maxVerticesPerStep?: number;
  /**
   * Callback invoked with the estimated vertex count for this step.
   */
  onStepVertices?: (vertices: number) => void;
  /**
   * Optional primitive bounds table (defaults to PRIMITIVE_BOUNDS in mm).
   */
  primitiveTable?: Record<string, Record<string, DimensionBound>>;
  /**
   * Optional unit label shown in dimension bounds errors (defaults to "mm").
   */
  unitLabel?: string;
}

/**
 * Validates a single SceneStep against structural rules, primitive bounds,
 * duplicate part IDs across the build so far, and vertex estimates for this step alone.
 *
 * @param data Unknown candidate step input
 * @param context Validation context including seen part IDs and step caps
 * @returns Array of diagnostic error strings. An empty array indicates a valid step.
 */
export function validateStep(
  data: unknown,
  context: StepValidationContext = {}
): string[] {
  const stepStartMs = context.timing ? performance.now() : 0;
  let stepSolverMs = 0;
  let stepFitCheckMs = 0;
  const errors: string[] = [];

  if (!data || typeof data !== "object") {
    if (context.timing) {
      context.timing.checkerMs += performance.now() - stepStartMs;
    }
    return ["Step must be a valid JSON object."];
  }

  const step = data as Partial<SceneStep>;

  // 1. Step number validation
  if (!isFiniteNumber(step.stepNumber)) {
    errors.push(
      `Step number must be a finite positive integer, received ${step.stepNumber}.`
    );
  }

  // 2. Title validation
  if (!step.title || typeof step.title !== "string") {
    errors.push(
      `Step ${step.stepNumber || "?"}: missing required string 'title'.`
    );
  }

  // 3. Parts array validation
  if (!Array.isArray(step.parts)) {
    errors.push(
      `Step ${step.stepNumber || "?"}: 'parts' must be an array of parts.`
    );
    return errors;
  }

  const currentStepNumber = isFiniteNumber(step.stepNumber) ? step.stepNumber : undefined;
  const validStepNumbers = context.validStepNumbers || (currentStepNumber !== undefined ? new Set([currentStepNumber]) : new Set<number>());
  const seenPartIds = context.seenPartIds;
  const stepPartIds = new Set<string>();

  let stepVertices = 0;
  const attachSpecErrorIds = new Set<string>();

  for (const part of step.parts) {
    if (!part || typeof part !== "object") {
      errors.push(`Step ${step.stepNumber}: part entry must be an object.`);
      continue;
    }

    const partRef = part.id ? `Part '${part.id}'` : "Unnamed part";

    // Part ID validation
    if (typeof part.id !== "string" || part.id.trim() === "") {
      errors.push(`Step ${step.stepNumber}: part is missing a valid string 'id'.`);
    } else {
      // Duplicate ID tracking across build so far and within step
      if (seenPartIds && seenPartIds.has(part.id)) {
        errors.push(
          `Duplicate part ID '${part.id}' already exists in an earlier step. Part IDs must be unique across the whole build.`
        );
      } else if (stepPartIds.has(part.id)) {
        errors.push(
          `Duplicate part ID '${part.id}' found in step ${step.stepNumber}. Part IDs must be unique across the whole build.`
        );
      }
      stepPartIds.add(part.id);
    }

    // Part step number validation
    if (!isFiniteNumber(part.step)) {
      errors.push(`${partRef}: 'step' must be a finite number, received ${part.step}.`);
    } else if (!validStepNumbers.has(part.step)) {
      const stepList = Array.from(validStepNumbers).sort((a, b) => a - b).join(", ");
      errors.push(
        `${partRef} references step ${part.step}, which does not exist in scene steps [${stepList}].`
      );
    }

    // Unknown primitive validation
    if (!part.primitive || !VALID_PRIMITIVES.includes(part.primitive)) {
      errors.push(
        `${partRef}: unknown primitive type '${part.primitive}'. Must be one of: ${VALID_PRIMITIVES.join(", ")}.`
      );
      continue;
    }

    // Dimensions validation
    if (!part.dimensions || typeof part.dimensions !== "object") {
      errors.push(`${partRef}: missing required dimensions object.`);
      continue;
    }

    // Accumulate vertex estimates for this step alone
    const partVerts = estimatePartVertices(part.primitive, part.dimensions as Record<string, any>);
    stepVertices += partVerts;

    // Validate bounds and non-finite dimensions
    validatePartDimensions(
      part as ScenePart,
      partRef,
      errors,
      context.primitiveTable ?? PRIMITIVE_BOUNDS,
      context.unitLabel ?? "mm"
    );

    // Validate rotation and position/attach vectors
    if (validatePartVectors(part as ScenePart, partRef, errors) && typeof part.id === "string" && part.id) {
      attachSpecErrorIds.add(part.id);
    }
  }

  // Solve attachments and run fit checks against prior parts
  const priorParts = context.priorParts ?? [];
  const solveStartMs = context.timing ? performance.now() : 0;
  const solved = context.skipAttachmentSolve
    ? { steps: [step as SceneStep], errors: [] }
    : solveStepsAttachments([step as SceneStep], priorParts);
  if (context.timing && !context.skipAttachmentSolve) {
    stepSolverMs = performance.now() - solveStartMs;
    context.timing.solverMs += stepSolverMs;
  }
  for (const pe of solved.errors) {
    if (!attachSpecErrorIds.has(pe.partId)) {
      errors.push(pe.message);
      attachSpecErrorIds.add(pe.partId);
    }
  }
  const solvedStep = solved.steps[0] ?? (step as SceneStep);
  const isBaseStep =
    context.isBaseStep !== undefined
      ? context.isBaseStep
      : context.priorParts !== undefined
        ? priorParts.length === 0 && currentStepNumber === 1
        : currentStepNumber === undefined || currentStepNumber === 1;
  const fitStartMs = context.timing ? performance.now() : 0;
  errors.push(
    ...checkStepFit(solvedStep, priorParts, {
      isBaseStep,
      unitLabel: context.unitLabel ?? "mm",
      skipPartIds: attachSpecErrorIds,
    })
  );
  if (context.timing) {
    stepFitCheckMs = performance.now() - fitStartMs;
    context.timing.fitCheckMs += stepFitCheckMs;
  }

  // Check: Step-level vertex estimate cap
  const maxStepVertices = context.maxVerticesPerStep ?? MAX_VERTICES_PER_STEP;
  if (stepVertices > maxStepVertices) {
    errors.push(
      `Estimated step ${step.stepNumber} vertex total (${stepVertices}) exceeds maximum limit of ${maxStepVertices} vertices.`
    );
  }

  // Register newly observed part IDs into the build context only when this step passes validation
  if (seenPartIds && errors.length === 0) {
    for (const id of stepPartIds) {
      seenPartIds.add(id);
    }
  }

  if (context.onStepVertices) {
    context.onStepVertices(stepVertices);
  }

  if (context.timing) {
    const stepTotalMs = performance.now() - stepStartMs;
    context.timing.checkerMs += Math.max(0, stepTotalMs - stepSolverMs - stepFitCheckMs);
  }

  return errors;
}

export interface ValidateSceneOptions {
  primitiveTable?: Record<string, Record<string, DimensionBound>>;
  unitLabel?: string;
  timing?: ValidationTimingStats;
}

/**
 * Validate a candidate 3D scene against all structural, topological, and safety rules.
 * Implemented on top of validateStep to eliminate rule duplication.
 *
 * @param data Unknown candidate scene input
 * @param options Optional bounds table and unit label overrides
 * @returns Array of diagnostic error strings. An empty array indicates a valid scene.
 */
export function validateScene(
  data: unknown,
  options: ValidateSceneOptions = {}
): string[] {
  const sceneStartMs = options.timing ? performance.now() : 0;
  const preSolverMs = options.timing?.solverMs ?? 0;
  const preFitCheckMs = options.timing?.fitCheckMs ?? 0;
  const preCheckerMs = options.timing?.checkerMs ?? 0;
  const errors: string[] = [];

  if (!data || typeof data !== "object") {
    if (options.timing) {
      options.timing.checkerMs += performance.now() - sceneStartMs;
    }
    return ["Scene must be a valid JSON object."];
  }

  const scene = data as Partial<Scene>;

  // 1. Schema version check
  if (scene.schemaVersion !== 1) {
    errors.push(
      `Invalid scene: schemaVersion must be 1, received ${scene.schemaVersion}.`
    );
  }

  // 2. Steps presence check
  if (!Array.isArray(scene.steps) || scene.steps.length === 0) {
    errors.push("Scene must contain at least one step in 'steps'.");
    if (options.timing) {
      options.timing.checkerMs += performance.now() - sceneStartMs;
    }
    return errors;
  }

  const validStepNumbers = new Set<number>();
  for (const step of scene.steps) {
    if (step && typeof step === "object" && isFiniteNumber(step.stepNumber)) {
      validStepNumbers.add(step.stepNumber);
    }
  }

  // Scene-wide checks: duplicate part IDs and part count cap
  let totalPartsCount = 0;
  const partIdOccurrences = new Map<string, number>();

  for (const step of scene.steps) {
    if (step && typeof step === "object" && Array.isArray(step.parts)) {
      totalPartsCount += step.parts.length;
      for (const part of step.parts) {
        if (part && typeof part.id === "string" && part.id.trim() !== "") {
          partIdOccurrences.set(part.id, (partIdOccurrences.get(part.id) || 0) + 1);
        }
      }
    }
  }

  // Check: Duplicate part IDs across scene
  for (const [id, count] of partIdOccurrences.entries()) {
    if (count > 1) {
      errors.push(
        `Duplicate part ID '${id}' found in scene (${count} occurrences). Part IDs must be unique across the scene.`
      );
    }
  }

  // Check: Part count over cap
  if (totalPartsCount > MAX_PARTS_PER_SCENE) {
    errors.push(
      `Scene part count (${totalPartsCount}) exceeds maximum limit of ${MAX_PARTS_PER_SCENE} parts.`
    );
  }

  // Solve attachments once across the whole scene so step validation, fit check, and completeness
  // checks all operate on resolved world coordinates and catch cross-step cycles/forward refs.
  const sceneSolveStartMs = options.timing ? performance.now() : 0;
  const solvedSceneResult = solveStepsAttachments(scene.steps as SceneStep[]);
  if (options.timing) {
    options.timing.solverMs += performance.now() - sceneSolveStartMs;
  }
  const solvedSteps = solvedSceneResult.steps;

  const minStepNum =
    validStepNumbers.size > 0 ? Math.min(...Array.from(validStepNumbers)) : 1;

  // Validate each step using validateStep
  let estimatedTotalVertices = 0;
  const seenPartIds = new Set<string>();
  const priorParts: ScenePart[] = [];

  for (const step of solvedSteps) {
    const isBaseStep = isFiniteNumber(step?.stepNumber)
      ? step.stepNumber === minStepNum
      : priorParts.length === 0;
    const stepErrors = validateStep(step, {
      seenPartIds,
      priorParts,
      isBaseStep,
      skipAttachmentSolve: true,
      validStepNumbers,
      primitiveTable: options.primitiveTable,
      unitLabel: options.unitLabel,
      timing: options.timing,
      onStepVertices: (stepVerts) => {
        estimatedTotalVertices += stepVerts;
      },
    });

    for (const err of stepErrors) {
      // Step-level duplicate ID messages are suppressed in validateScene since scene-wide
      // duplicate checks already produce the canonical scene-level diagnostic format.
      if (!err.startsWith("Duplicate part ID '")) {
        errors.push(err);
      }
    }

    if (step && Array.isArray(step.parts)) {
      for (const p of step.parts) {
        if (p && typeof p === "object") {
          priorParts.push(p);
        }
      }
    }
  }

  for (const pe of solvedSceneResult.errors) {
    const hasSpecErrorAlready = errors.some((e) =>
      e.startsWith(`Part '${pe.partId}' attachment failed (`)
    );
    if (!hasSpecErrorAlready) {
      errors.push(pe.message);
    }
  }

  // Check: Estimated vertex total over cap across scene
  if (estimatedTotalVertices > MAX_VERTICES_PER_SCENE) {
    errors.push(
      `Estimated scene vertex total (${estimatedTotalVertices}) exceeds maximum limit of ${MAX_VERTICES_PER_SCENE} vertices.`
    );
  }

  // Check: Assembly completeness (Step-1 planned part groups and enclosure closures)
  errors.push(...checkSceneCompleteness({ steps: solvedSteps }));

  if (options.timing) {
    const sceneElapsedMs = performance.now() - sceneStartMs;
    const solverDelta = options.timing.solverMs - preSolverMs;
    const fitDelta = options.timing.fitCheckMs - preFitCheckMs;
    const stepCheckerDelta = options.timing.checkerMs - preCheckerMs;
    const extraSceneCheckerMs = Math.max(
      0,
      sceneElapsedMs - solverDelta - fitDelta - stepCheckerDelta
    );
    options.timing.checkerMs += extraSceneCheckerMs;
  }

  return errors;
}

const TOKEN_SINGULAR_MAP: Record<string, string> = {
  panels: "panel",
  boards: "board",
  plates: "plate",
  rails: "rail",
  bars: "bar",
  beams: "beam",
  frames: "frame",
  shelves: "shelf",
  drawers: "drawer",
  doors: "door",
  lids: "lid",
  caps: "cap",
  aprons: "apron",
  stretchers: "stretcher",
  braces: "brace",
  posts: "post",
  legs: "leg",
  supports: "support",
  walls: "wall",
  slats: "slat",
  trays: "tray",
  glides: "glide",
  handles: "handle",
  spindles: "spindle",
  springs: "spring",
  baseplates: "baseplate",
  cushions: "cushion",
  armrests: "armrest",
  backrests: "backrest",
  sides: "side",
  tops: "top",
  tiers: "tier",
  uprights: "upright",
};

const MODIFIER_SYNONYMS: Record<string, string[]> = {
  back: ["back", "rear"],
  rear: ["back", "rear"],
  top: ["top", "upper", "roof", "crown", "cap", "lid"],
  upper: ["top", "upper", "roof", "crown", "cap", "lid"],
  bottom: ["bottom", "lower", "base", "floor"],
  lower: ["bottom", "lower", "base", "floor"],
  side: ["side", "upright", "lateral"],
  left: ["left"],
  right: ["right"],
  front: ["front", "face"],
};

const NOUN_SYNONYMS: Record<string, string[]> = {
  panel: ["panel", "board", "plate", "slab", "wall", "piece", "upright"],
  board: ["board", "panel", "slab", "plate"],
  plate: ["plate", "panel", "board", "baseplate"],
  shelf: ["shelf", "tier"],
  tray: ["tray", "drawer", "raceway"],
  drawer: ["drawer", "tray"],
  rail: ["rail", "bar", "apron", "stretcher"],
  support: ["support", "brace", "stretcher", "post", "leg"],
  top: ["top", "desktop", "tabletop", "slab", "cap", "lid"],
};

function tokenizeNormalized(text: string): string[] {
  const rawTokens = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  return rawTokens.map((tok) => TOKEN_SINGULAR_MAP[tok] ?? tok);
}

/**
 * Extracts generic structural part groups planned or listed in step 1
 * (`plan`, `title`, `subtitle`, `description`).
 */
export function extractPlannedPartGroups(step1: unknown): string[] {
  if (!step1 || typeof step1 !== "object") {
    return [];
  }

  const record = step1 as {
    title?: unknown;
    subtitle?: unknown;
    description?: unknown;
    plan?: unknown;
  };

  const groups = new Set<string>();

  if (Array.isArray(record.plan)) {
    for (const entry of record.plan) {
      const text =
        typeof entry === "string"
          ? entry
          : entry && typeof entry === "object"
            ? String(
                (entry as { name?: unknown; title?: unknown; part?: unknown })
                  .name ??
                  (entry as { title?: unknown }).title ??
                  (entry as { part?: unknown }).part ??
                  ""
              )
            : "";
      const norm = tokenizeNormalized(text).join(" ");
      if (norm) {
        groups.add(norm);
      }
    }
  } else if (typeof record.plan === "string" && record.plan.trim() !== "") {
    for (const segment of record.plan.split(/[,;]|\band\b/i)) {
      const norm = tokenizeNormalized(segment).join(" ");
      if (norm) {
        groups.add(norm);
      }
    }
  }

  const textSources = [record.subtitle, record.description]
    .filter((v): v is string => typeof v === "string" && v.trim() !== "")
    .join(" . ");

  if (textSources) {
    const qualifiedPattern =
      /\b(left|right|side|top|bottom|back|rear|front|upper|lower)\s+(panel|panels|board|boards|plate|plates|rail|rails|bar|bars|beam|beams|frame|frames|shelf|shelves|drawer|drawers|door|doors|lid|lids|cap|caps|trim|apron|aprons|stretcher|stretchers|brace|braces|post|posts|leg|legs|support|supports|wall|walls|slat|slats|tray|trays|top)\b/gi;
    for (const match of textSources.matchAll(qualifiedPattern)) {
      const norm = tokenizeNormalized(`${match[1]} ${match[2]}`).join(" ");
      if (norm) {
        groups.add(norm);
      }
    }

    const nounPattern =
      /\b(shelves|shelf|drawers|drawer|doors|door|legs|leg|glides|glide|aprons|apron|stretchers|stretcher|spindle|baseplate|spring|desktop|tabletop|backrest|armrest|cushion|cushions|seat|headboard|footboard)\b/gi;
    for (const match of textSources.matchAll(nounPattern)) {
      const norm = tokenizeNormalized(match[1]).join(" ");
      if (norm) {
        groups.add(norm);
      }
    }
  }

  return Array.from(groups);
}

function partMatchesGroup(partTokens: string[], groupPhrase: string): boolean {
  const groupTokens = tokenizeNormalized(groupPhrase);
  if (groupTokens.length === 0) {
    return true;
  }

  return groupTokens.every((reqTok, idx) => {
    const synonyms =
      idx === groupTokens.length - 1
        ? NOUN_SYNONYMS[reqTok] ?? MODIFIER_SYNONYMS[reqTok] ?? [reqTok]
        : MODIFIER_SYNONYMS[reqTok] ?? NOUN_SYNONYMS[reqTok] ?? [reqTok];
    return partTokens.some((pt) => synonyms.includes(pt));
  });
}

/**
 * Checks scene completeness across all validated steps:
 * 1. Every structural part group referenced in Step 1's plan or description appears in at least one step.
 * 2. Multi-panel opposing-side enclosures with multiple horizontal tiers include both a top closure and a rear/back panel.
 */
export function checkSceneCompleteness(scene: { steps: SceneStep[] }): string[] {
  const errors: string[] = [];
  if (!scene || !Array.isArray(scene.steps) || scene.steps.length === 0) {
    return errors;
  }

  // Every step after step 1 must introduce at least one part
  if (scene.steps.length >= 2) {
    for (let i = 1; i < scene.steps.length; i++) {
      const step = scene.steps[i];
      if (!step || !Array.isArray(step.parts) || step.parts.length === 0) {
        const stepNum =
          step && isFiniteNumber(step.stepNumber) ? step.stepNumber : i + 1;
        errors.push(
          `Incomplete build: step ${stepNum} has empty parts (parts: []). Each step after step 1 must add at least one part.`
        );
      }
    }
  }

  const allParts: ScenePart[] = [];
  for (const step of scene.steps) {
    if (step && Array.isArray(step.parts)) {
      for (const part of step.parts) {
        if (part && typeof part === "object") {
          allParts.push(part);
        }
      }
    }
  }
  if (allParts.length === 0) {
    return errors;
  }

  const partTokenLists = allParts.map((part) =>
    tokenizeNormalized(`${part.name ?? ""} ${part.id ?? ""}`)
  );

  // 1. Verify every part group listed in Step 1 appears in at least one step
  const plannedGroups = extractPlannedPartGroups(scene.steps[0]);
  for (const group of plannedGroups) {
    const found = partTokenLists.some((tokens) => partMatchesGroup(tokens, group));
    if (!found) {
      errors.push(
        `Incomplete build: step 1 plan references '${group}', but no matching part appears in any step.`
      );
    }
  }

  // 2. Generic geometric check for vertical opposing-side enclosures with horizontal tiers
  const verticalSidePanels: Array<{
    x: number;
    topY: number;
    bottomY: number;
    height: number;
  }> = [];
  const horizontalTiers: Array<{ topY: number; width: number }> = [];
  let hasNamedTopClosure = false;
  let hasNamedRearClosure = false;
  let hasRearPlanePanel = false;

  for (let i = 0; i < allParts.length; i++) {
    const part = allParts[i];
    const tokens = partTokenLists[i];
    if (
      tokens.some((t) =>
        ["top", "upper", "roof", "crown", "cap", "lid", "desktop", "tabletop"].includes(t)
      )
    ) {
      hasNamedTopClosure = true;
    }
    if (tokens.some((t) => ["back", "rear", "backrest", "backplate"].includes(t))) {
      hasNamedRearClosure = true;
    }

    if (part.primitive !== "box" || !part.dimensions || !part.position) {
      continue;
    }
    const dims = part.dimensions as BoxDimensions;
    const pos = part.position;
    if (
      !isFiniteNumber(dims.width) ||
      !isFiniteNumber(dims.height) ||
      !isFiniteNumber(dims.depth) ||
      !isFiniteNumber(pos.x) ||
      !isFiniteNumber(pos.y)
    ) {
      continue;
    }

    // Thin tall vertical lateral panel (e.g., left/right upright or side wall)
    const isLateralVerticalPanel =
      dims.height >= dims.width * 3 &&
      dims.depth >= dims.width * 3 &&
      dims.height > dims.depth * 0.5;
    if (isLateralVerticalPanel) {
      verticalSidePanels.push({
        x: pos.x,
        topY: pos.y + dims.height / 2,
        bottomY: pos.y - dims.height / 2,
        height: dims.height,
      });
    }

    // Thin wide horizontal board (e.g., shelf / bottom / top panel)
    const isHorizontalBoard =
      dims.width >= dims.height * 3 && dims.depth >= dims.height * 2;
    if (isHorizontalBoard) {
      horizontalTiers.push({
        topY: pos.y + dims.height / 2,
        width: dims.width,
      });
    }

    // Thin vertical front/rear panel (small depth compared to width & height)
    const isRearFacingPanel =
      dims.width >= dims.depth * 3 && dims.height >= dims.depth * 3;
    if (isRearFacingPanel) {
      hasRearPlanePanel = true;
    }
  }

  if (verticalSidePanels.length >= 2) {
    const xs = verticalSidePanels.map((p) => p.x);
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs);
    const maxSideHeight = Math.max(...verticalSidePanels.map((p) => p.height));
    const maxSideTopY = Math.max(...verticalSidePanels.map((p) => p.topY));
    const shelfLikeTiers = allParts.filter((p, idx) =>
      partTokenLists[idx].some((t) => t === "shelf" || t === "tier")
    );

    if (maxX - minX > 0 && (shelfLikeTiers.length >= 2 || horizontalTiers.length >= 3)) {
      const hasGeometricTop = horizontalTiers.some(
        (t) => t.topY >= maxSideTopY - maxSideHeight * 0.12
      );
      if (!hasNamedTopClosure && !hasGeometricTop) {
        errors.push(
          "Incomplete enclosure build: opposing vertical side panels and tiers are missing a top closure panel."
        );
      }
      if (!hasNamedRearClosure && !hasRearPlanePanel) {
        errors.push(
          "Incomplete enclosure build: opposing vertical side panels and tiers are missing a back panel."
        );
      }
    }
  }

  return errors;
}
