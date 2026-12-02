/**
 * Viewer Unit Normalization Utilities
 *
 * The Three.js viewer renders at centimeter-like world scale while models
 * typically output dimensions, positions, and camera distances in millimeters.
 * Dividing spatial coordinates by MM_PER_VIEWER_UNIT (10) normalizes mm to cm,
 * and cameraPreset.distance is clamped per step against the cumulative visible
 * model bounding box so tall builds fit cleanly inside the viewport.
 */

import type {
  Scene,
  ScenePart,
  SceneStep,
  Vector3D,
} from "./types.ts";
import { PRIMITIVE_BOUNDS, type DimensionBound, type ValidationTimingStats } from "./sceneValidator.ts";
import { getPartWorldAabb, solveStepsAttachments } from "./placement.ts";

type CameraPreset = SceneStep["cameraPreset"];

/**
 * Conversion factor from model millimeter output to viewer units (centimeters).
 */
export const MM_PER_VIEWER_UNIT = 10;

export const MIN_CAMERA_DISTANCE_EXTENT_FACTOR = 1.6;
export const MIN_CAMERA_DISTANCE = MIN_CAMERA_DISTANCE_EXTENT_FACTOR * 1;
export const MAX_CAMERA_DISTANCE = 400;
export const DEFAULT_CAMERA_PHI = 1.0;
export const MIN_CAMERA_PHI = 0.6;
export const MAX_CAMERA_PHI = 1.3;
export const DEFAULT_CAMERA_THETA = 0.6;

const NON_SPATIAL_DIMENSION_KEYS = new Set([
  "radialSegments",
  "segments",
  "coils",
]);

function scaleSpatialNumber(value: unknown, factor: number): unknown {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value / factor;
  }
  return value;
}

function normalizeProfile(profile: unknown, factor: number): unknown {
  if (!Array.isArray(profile)) {
    return profile;
  }
  return profile.map((pt) => {
    if (!Array.isArray(pt)) {
      return pt;
    }
    return pt.map((coord) => scaleSpatialNumber(coord, factor));
  });
}

function normalizeDimensions(
  dims: Record<string, unknown>,
  factor: number
): Record<string, unknown> {
  if (!dims || typeof dims !== "object") {
    return dims;
  }
  const normalized: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(dims)) {
    if (key === "profile") {
      normalized[key] = normalizeProfile(val, factor);
    } else if (NON_SPATIAL_DIMENSION_KEYS.has(key)) {
      normalized[key] = val;
    } else {
      normalized[key] = scaleSpatialNumber(val, factor);
    }
  }
  return normalized;
}

function normalizeVector(vec: Vector3D, factor: number): Vector3D {
  if (!vec || typeof vec !== "object") {
    return vec;
  }
  return {
    ...vec,
    x: scaleSpatialNumber(vec.x, factor) as number,
    y: scaleSpatialNumber(vec.y, factor) as number,
    z: scaleSpatialNumber(vec.z, factor) as number,
  };
}

function cloneVector(vec: Vector3D): Vector3D {
  if (!vec || typeof vec !== "object") {
    return vec;
  }
  return { ...vec };
}

function normalizeCameraPreset(
  preset: CameraPreset | undefined,
  factor: number
): CameraPreset | undefined {
  if (!preset || typeof preset !== "object") {
    return preset;
  }
  return {
    ...preset,
    distance: scaleSpatialNumber(preset.distance, factor) as number,
  };
}

function normalizePart(part: ScenePart, factor: number): ScenePart {
  if (!part || typeof part !== "object") {
    return part;
  }
  const normalized: ScenePart = {
    ...part,
    dimensions: normalizeDimensions(
      part.dimensions as Record<string, unknown>,
      factor
    ) as ScenePart["dimensions"],
    rotation: cloneVector(part.rotation),
  };
  if (part.position !== undefined) {
    normalized.position = normalizeVector(part.position, factor);
  }
  // attach.offset is already in viewer cm per the attachment specification
  if (part.attach !== undefined) {
    normalized.attach =
      typeof part.attach === "object" && part.attach !== null
        ? {
            ...part.attach,
            ...(Array.isArray(part.attach.offset)
              ? { offset: [...part.attach.offset] as [number, number] }
              : {}),
          }
        : part.attach;
  }
  return normalized;
}

interface AabbBounds {
  minX: number;
  minY: number;
  minZ: number;
  maxX: number;
  maxY: number;
  maxZ: number;
  empty: boolean;
}

function expandAabbByPart(bounds: AabbBounds, part: ScenePart): void {
  const aabb = getPartWorldAabb(part);
  if (!aabb) {
    return;
  }
  const [minX, minY, minZ] = aabb.min;
  const [maxX, maxY, maxZ] = aabb.max;

  if (bounds.empty) {
    bounds.minX = minX;
    bounds.maxX = maxX;
    bounds.minY = minY;
    bounds.maxY = maxY;
    bounds.minZ = minZ;
    bounds.maxZ = maxZ;
    bounds.empty = false;
  } else {
    bounds.minX = Math.min(bounds.minX, minX);
    bounds.maxX = Math.max(bounds.maxX, maxX);
    bounds.minY = Math.min(bounds.minY, minY);
    bounds.maxY = Math.max(bounds.maxY, maxY);
    bounds.minZ = Math.min(bounds.minZ, minZ);
    bounds.maxZ = Math.max(bounds.maxZ, maxZ);
  }
}

/**
 * Computes the largest bounding-box dimension (in viewer cm) across all parts
 * visible across the provided steps.
 */
export function computeLargestExtentForSteps(steps: readonly SceneStep[]): number {
  const bounds: AabbBounds = {
    minX: 0,
    minY: 0,
    minZ: 0,
    maxX: 0,
    maxY: 0,
    maxZ: 0,
    empty: true,
  };
  for (const step of steps) {
    if (!step || !Array.isArray(step.parts)) continue;
    for (const part of step.parts) {
      expandAabbByPart(bounds, part);
    }
  }
  if (bounds.empty) {
    return 0;
  }
  return Math.max(
    bounds.maxX - bounds.minX,
    bounds.maxY - bounds.minY,
    bounds.maxZ - bounds.minZ
  );
}

/**
 * Normalizes a single parsed SceneStep from model mm to viewer cm, clamping
 * cameraPreset.distance against the cumulative bounding box of previousSteps + this step.
 */
export function normalizeStepToViewerUnits(
  rawStep: SceneStep,
  previousNormalizedSteps: readonly SceneStep[] = [],
  timing?: ValidationTimingStats
): SceneStep {
  if (!rawStep || typeof rawStep !== "object") {
    return rawStep;
  }

  const initialStep: SceneStep = {
    ...rawStep,
    ...(rawStep.cameraPreset !== undefined
      ? { cameraPreset: normalizeCameraPreset(rawStep.cameraPreset, MM_PER_VIEWER_UNIT) }
      : {}),
    parts: Array.isArray(rawStep.parts)
      ? rawStep.parts.map((part) => normalizePart(part, MM_PER_VIEWER_UNIT))
      : rawStep.parts,
  };

  const priorParts: ScenePart[] = [];
  for (const prev of previousNormalizedSteps) {
    if (prev && Array.isArray(prev.parts)) {
      for (const p of prev.parts) {
        if (p && typeof p === "object") {
          priorParts.push(p);
        }
      }
    }
  }
  const solveStartMs = timing ? performance.now() : 0;
  const solved = solveStepsAttachments([initialStep], priorParts);
  if (timing) {
    timing.solverMs += performance.now() - solveStartMs;
  }
  const normalizedStep: SceneStep = solved.steps[0] ?? initialStep;

  const largestDim = computeLargestExtentForSteps([
    ...previousNormalizedSteps,
    normalizedStep,
  ]);
  const computedTargetDistance = Math.min(
    MAX_CAMERA_DISTANCE,
    Math.max(
      MIN_CAMERA_DISTANCE,
      MIN_CAMERA_DISTANCE_EXTENT_FACTOR * largestDim
    )
  );

  const rawPreset = normalizedStep.cameraPreset;
  const hasDistance =
    rawPreset !== undefined &&
    rawPreset !== null &&
    typeof rawPreset.distance === "number" &&
    Number.isFinite(rawPreset.distance);
  const hasPhi =
    rawPreset !== undefined &&
    rawPreset !== null &&
    typeof rawPreset.phi === "number" &&
    Number.isFinite(rawPreset.phi);
  const hasTheta =
    rawPreset !== undefined &&
    rawPreset !== null &&
    typeof rawPreset.theta === "number" &&
    Number.isFinite(rawPreset.theta);

  const clampedDistance = hasDistance
    ? Math.min(
        MAX_CAMERA_DISTANCE,
        Math.max(computedTargetDistance, rawPreset.distance)
      )
    : computedTargetDistance;

  const clampedPhi = hasPhi
    ? Math.min(MAX_CAMERA_PHI, Math.max(MIN_CAMERA_PHI, rawPreset.phi))
    : DEFAULT_CAMERA_PHI;

  normalizedStep.cameraPreset = {
    ...(rawPreset && typeof rawPreset === "object" ? rawPreset : {}),
    distance: clampedDistance,
    phi: clampedPhi,
    theta: hasTheta ? rawPreset.theta : DEFAULT_CAMERA_THETA,
  };

  return normalizedStep;
}

/**
 * Purely converts millimeter scene coordinates into viewer units (centimeters)
 * by dividing every spatial dimension, position component, and cameraPreset.distance
 * by MM_PER_VIEWER_UNIT (10), clamping per-step cameraPreset.distance against
 * the cumulative visible bounding box, and clamping cameraPreset.phi to [0.6, 1.3] radians.
 * Leaves theta, rotation, qty, and segment/coil counts untouched.
 */
export function normalizeSceneToViewerUnits(scene: Scene): Scene {
  if (!scene || typeof scene !== "object") {
    return scene;
  }
  if (!Array.isArray(scene.steps)) {
    return { ...scene };
  }
  const normalizedSteps: SceneStep[] = [];
  for (const step of scene.steps) {
    normalizedSteps.push(normalizeStepToViewerUnits(step, normalizedSteps));
  }
  return {
    ...scene,
    steps: normalizedSteps,
  };
}

/**
 * Converts a millimeter primitive bounds table into viewer units (centimeters),
 * leaving dimensionless count bounds (radialSegments, segments, coils) unchanged.
 */
export function convertPrimitiveBoundsToViewerUnits(
  boundsTable: Record<string, Record<string, DimensionBound>> = PRIMITIVE_BOUNDS
): Record<string, Record<string, DimensionBound>> {
  const converted: Record<string, Record<string, DimensionBound>> = {};
  for (const [primitive, dims] of Object.entries(boundsTable)) {
    const scaledDims: Record<string, DimensionBound> = {};
    for (const [dimKey, bound] of Object.entries(dims)) {
      if (NON_SPATIAL_DIMENSION_KEYS.has(dimKey)) {
        scaledDims[dimKey] = { min: bound.min, max: bound.max };
      } else {
        scaledDims[dimKey] = {
          min: bound.min / MM_PER_VIEWER_UNIT,
          max: bound.max / MM_PER_VIEWER_UNIT,
        };
      }
    }
    converted[primitive] = scaledDims;
  }
  return converted;
}

/**
 * Canonical primitive bounds expressed in viewer units (centimeters).
 */
export const VIEWER_PRIMITIVE_BOUNDS: Record<
  string,
  Record<string, DimensionBound>
> = convertPrimitiveBoundsToViewerUnits(PRIMITIVE_BOUNDS);
