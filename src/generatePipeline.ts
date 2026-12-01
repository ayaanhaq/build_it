/**
 * 3D Build Generation Pipeline
 *
 * Implements streaming JSON step parsing, prompt construction, step validation,
 * error handling, and automated retry loops with a mock/fake model client.
 */

import type { SceneStep } from "./types.ts";
import {
  validateScene,
  validateStep,
  checkSceneCompleteness,
  PRIMITIVE_BOUNDS,
  VALID_PRIMITIVES,
  type DimensionBound,
} from "./sceneValidator.ts";
import {
  convertPrimitiveBoundsToViewerUnits,
  normalizeStepToViewerUnits,
} from "./sceneUnits.ts";
import { REAL_TONES } from "./three-scene.ts";

export interface ModelStreamMetadata {
  finishReason?: string;
  streamError?: string;
  maxTokens?: number;
}

export interface ModelGenerateOptions {
  maxTokens?: number;
  responseFormat?: Record<string, unknown>;
  onMetadata?: (meta: ModelStreamMetadata) => void;
}

/**
 * Streaming model client interface.
 * Returns an async or synchronous stream of raw text chunks given a prompt.
 */
export interface ModelClient {
  generateStream(
    prompt: string,
    options?: ModelGenerateOptions
  ): AsyncIterable<string> | Iterable<string>;
}

export type FakeChunkSource =
  | string[]
  | ((
      prompt: string,
      options?: ModelGenerateOptions
    ) => string[] | AsyncIterable<string> | Iterable<string>);

/**
 * FakeModelClient for unit and integration testing.
 * Replays pre-configured sequences of chunk responses or handles prompts dynamically.
 */
export class FakeModelClient implements ModelClient {
  private responses: FakeChunkSource[];
  public recordedPrompts: string[] = [];
  public recordedOptions: (ModelGenerateOptions | undefined)[] = [];

  constructor(responses: FakeChunkSource[] | FakeChunkSource) {
    if (Array.isArray(responses) && responses.length > 0 && (Array.isArray(responses[0]) || typeof responses[0] === "function")) {
      this.responses = [...(responses as FakeChunkSource[])];
    } else {
      this.responses = [responses as FakeChunkSource];
    }
  }

  async *generateStream(
    prompt: string,
    options?: ModelGenerateOptions
  ): AsyncIterable<string> {
    this.recordedPrompts.push(prompt);
    this.recordedOptions.push(options);
    const resp = this.responses.shift();
    if (!resp) {
      return;
    }
    if (typeof resp === "function") {
      const generated = resp(prompt, options);
      for await (const chunk of generated) {
        yield chunk;
      }
    } else {
      for (const chunk of resp) {
        yield chunk;
      }
    }
  }
}

/**
 * Canonical list of allowed color tone names from the physical palette.
 */
export const ALLOWED_PALETTE_NAMES: readonly string[] = Object.freeze(
  Object.keys(REAL_TONES)
);

/**
 * Builds the comprehensive generation prompt containing the request, schema,
 * supported primitive list, dimension bounds, and palette names.
 */
export function buildPrompt(
  request: string,
  schema: unknown,
  primitiveTable: Record<string, Record<string, DimensionBound>> = PRIMITIVE_BOUNDS,
  paletteNames: readonly string[] = ALLOWED_PALETTE_NAMES
): string {
  const schemaStr =
    typeof schema === "string" ? schema : JSON.stringify(schema, null, 2);
  const primitivesList = Object.keys(primitiveTable).join(", ");
  const extrudeGuidance = Object.prototype.hasOwnProperty.call(primitiveTable, "extrude")
    ? [
        "",
        "For primitive 'extrude': closed 2D polygon in the XZ plane extruded along +Y by height (in millimeters, relative to position; 3 to 64 points; do not repeat the first point).",
        'Example L-bracket: {"primitive": "extrude", "dimensions": {"profile": [[0,0],[60,0],[60,10],[10,10],[10,60],[0,60]], "height": 30}}',
      ]
    : [];
  const boundsStr = JSON.stringify(primitiveTable, null, 2);
  const palettesStr = paletteNames.join(", ");

  return [
    "=== 3D ASSEMBLY GENERATION INSTRUCTIONS ===",
    `User Request: ${request}`,
    "",
    "=== TARGET SCHEMA ===",
    schemaStr,
    "",
    "=== ALLOWED PRIMITIVES ===",
    primitivesList,
    ...extrudeGuidance,
    "",
    "=== DIMENSION BOUNDS (MILLIMETERS & CONSTRAINTS) ===",
    boundsStr,
    "",
    "=== ALLOWED PALETTE COLORS ===",
    palettesStr,
    "",
    "=== PLACEMENT RULES (ATTACH BY FACE) ===",
    "Do NOT guess or invent absolute {x, y, z} coordinates for non-base parts.",
    "Only the initial anchor/base part(s) in step 1 may use absolute 'position' ({x, y, z} in MILLIMETERS, with base feet/bottom resting on floor y = 0).",
    "For EVERY part added after the base set, specify 'attach' instead of 'position', describing which earlier part and face it touches:",
    '  "attach": { "to": "<earlier part id>", "face": "top|bottom|left|right|front|back", "offset": [u, v] }',
    "- 'face' is the face of target '<earlier part id>' that this part sits on; the solver places this part's opposing face flush against it (top=+Y, bottom=-Y, left=-X, right=+X, front=+Z, back=-Z).",
    "- Optional 'offset': [u, v] in cm shifts along that face's plane from its face center ([x, z] for top/bottom, [x, y] for front/back, [z, y] for left/right). Omit or use [0, 0] ONLY when both centers align.",
    "- Centering rule: because [u, v] is relative to the TARGET face center, when attaching a wide spanning part (e.g. a top slab, lid, rear board, or seat) onto a narrow edge, wall, or corner leg, set 'offset' inward toward the assembly center (or attach onto an already-centered base panel) so it does not overhang one side.",
    "- Flush floor rule: when attaching a tall side wall to the side/front/back face of a thin floor base slab, set vertical offset v = +(wall_height - base_thickness)/2 (in cm) so both bottoms rest flush on y = 0.",
    "- Keep step 1 minimal (only the base foundation such as a bottom slab, legs, or uprights) and add remaining structural parts step-by-step using 'attach'.",
    "Example 1 (two boxes):",
    '  Step 1 base_box: {"id":"base_box","primitive":"box","dimensions":{"width":100,"height":100,"depth":100},"position":{"x":0,"y":50,"z":0},"rotation":{"x":0,"y":0,"z":0},"color":"tan","material":"oak","step":1,"qty":1}',
    '  Step 2 top_box (attached): {"id":"top_box","primitive":"box","dimensions":{"width":60,"height":40,"depth":60},"attach":{"to":"base_box","face":"top","offset":[0,0]},"rotation":{"x":0,"y":0,"z":0},"color":"brown","material":"oak","step":2,"qty":1}',
    "",
    "=== OUTPUT FORMAT ===",
    "Output each step as a single newline-delimited JSON line conforming to the SceneStep schema.",
    "Dimensions (and step 1 base positions / cameraPreset.distance) must be in MILLIMETERS; optional attach.offset [u, v] is in cm.",
    "In step 1's description, name all major structural part groups that the complete assembly will include (e.g., side panels, top panel, bottom panel, shelves, back panel, legs, rails, or drawers as appropriate).",
    "Introduce parts progressively in the step where they are assembled—do NOT put all parts in step 1. Step 1 may introduce only the base parts.",
    "Every step after step 1 MUST add at least one new part in 'parts' (do NOT emit parts: [] after step 1; scenes with empty assembly steps are rejected).",
    "Example progressive assembly (stool): step 1 introduces the base legs (parts: [leg_1, leg_2, leg_3, leg_4] with floor positions); step 2 attaches seat onto leg_1 using attach: {\"to\":\"leg_1\",\"face\":\"top\",\"offset\":[12,12]} (parts: [seat]).",
    "Emit sequential steps covering every planned part group and closing any enclosure panels before ending the stream.",
    "Do not wrap lines in markdown code blocks.",
  ].join("\n");
}

/**
 * Result emitted for each parsed streamed line.
 */
export interface ParsedStreamItem {
  step?: SceneStep;
  error?: string;
  rawLine: string;
}

interface FencePreprocessItem {
  line?: string;
  error?: string;
  rawLine?: string;
}

/**
 * Removes leading and trailing Markdown code fences (including language tags
 * such as ```json) across chunk boundaries without altering content inside
 * JSON strings. Emits an error item at EOF if an opening fence was never closed.
 */
async function* preprocessMarkdownFences(
  chunks: AsyncIterable<string> | Iterable<string>
): AsyncGenerator<FencePreprocessItem, void, unknown> {
  let buffer = "";
  let fenceOpen = false;
  let openFenceMarker = "";

  const processCompletedLine = (rawLine: string): FencePreprocessItem[] => {
    const lineWithoutCr = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const trimmed = lineWithoutCr.trim();
    if (!trimmed) {
      return [];
    }

    // Case 1: Line is purely a Markdown fence marker (e.g. "```", "```json")
    const pureFenceMatch = trimmed.match(/^```([a-zA-Z0-9_-]*)$/);
    if (pureFenceMatch) {
      if (!fenceOpen) {
        fenceOpen = true;
        openFenceMarker = trimmed;
        return [];
      }
      if (pureFenceMatch[1] === "") {
        fenceOpen = false;
        openFenceMarker = "";
        return [];
      }
      // Nested opening marker inside an already-open fence; leave fenceOpen true
      return [];
    }

    let content = trimmed;

    // Case 2: Inline opening fence immediately preceding a JSON object (e.g. ```json{...})
    if (!fenceOpen) {
      const inlineOpenMatch = content.match(/^```(?:[a-zA-Z0-9_-]+)?\s*(\{[\s\S]*)$/);
      if (inlineOpenMatch) {
        fenceOpen = true;
        openFenceMarker = "```";
        content = inlineOpenMatch[1];
      }
    }

    // Case 3: Inline closing fence at the end of a JSON object line (e.g. {...}```)
    if (fenceOpen && /\}\s*```$/.test(content)) {
      content = content.replace(/\s*```$/, "");
      fenceOpen = false;
      openFenceMarker = "";
    }

    return [{ line: content }];
  };

  for await (const chunk of chunks) {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";

    for (const line of lines) {
      for (const item of processCompletedLine(line)) {
        yield item;
      }
    }
  }

  if (buffer.trim()) {
    for (const item of processCompletedLine(buffer)) {
      yield item;
    }
  }

  if (fenceOpen) {
    yield {
      error: "Unclosed Markdown code fence in model output: missing closing ```.",
      rawLine: openFenceMarker,
    };
  }
}

/**
 * Maximum size in UTF-8 bytes allowed for a single pending (unclosed) JSON object.
 */
export const MAX_PENDING_OBJECT_BYTES = 64 * 1024;

export interface ExtractedJsonItem {
  objectText?: string;
  error?: string;
  rawText: string;
}

function utf8CodePointBytes(ch: string): number {
  const cp = ch.codePointAt(0) ?? 0;
  if (cp <= 0x7f) return 1;
  if (cp <= 0x7ff) return 2;
  if (cp <= 0xffff) return 3;
  return 4;
}

/**
 * Extracts brace-balanced JSON objects from a stream of text chunks.
 * Ignores braces inside JSON strings (including escaped quotes).
 * Caps a single pending object at MAX_PENDING_OBJECT_BYTES (64 KB).
 */
export async function* extractBraceBalancedObjects(
  chunks: AsyncIterable<string> | Iterable<string>,
  maxPendingBytes: number = MAX_PENDING_OBJECT_BYTES
): AsyncGenerator<ExtractedJsonItem, void, unknown> {
  let pending = "";
  let pendingBytes = 0;
  let stray = "";
  let depth = 0;
  let inString = false;
  let escaped = false;

  for await (const chunk of chunks) {
    for (const ch of chunk) {
      if (depth === 0) {
        if (ch === "{") {
          if (stray.trim()) {
            const trimmedStray = stray.trim();
            yield { objectText: trimmedStray, rawText: trimmedStray };
          }
          stray = "";
          depth = 1;
          pending = "{";
          pendingBytes = 1;
          inString = false;
          escaped = false;
        } else if (ch === "\n") {
          if (stray.trim()) {
            const trimmedStray = stray.trim();
            yield { objectText: trimmedStray, rawText: trimmedStray };
          }
          stray = "";
        } else if (stray.length > 0 || !/\s/.test(ch)) {
          stray += ch;
        }
        continue;
      }

      pending += ch;
      pendingBytes += utf8CodePointBytes(ch);

      if (pendingBytes > maxPendingBytes) {
        yield {
          error: `Pending JSON object exceeded ${Math.round(maxPendingBytes / 1024)} KB cap (${maxPendingBytes} bytes): missing closing '}'.`,
          rawText: pending.slice(0, 200),
        };
        pending = "";
        pendingBytes = 0;
        depth = 0;
        inString = false;
        escaped = false;
        return;
      }

      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
      } else {
        if (ch === '"') {
          inString = true;
        } else if (ch === "{") {
          depth++;
        } else if (ch === "}") {
          depth--;
          if (depth === 0) {
            const completed = pending;
            pending = "";
            pendingBytes = 0;
            inString = false;
            escaped = false;
            yield { objectText: completed, rawText: completed };
          }
        }
      }
    }
  }

  if (stray.trim()) {
    const trimmedStray = stray.trim();
    yield { objectText: trimmedStray, rawText: trimmedStray };
  }

  if (depth > 0 && pending.trim()) {
    yield {
      error: "Unexpected end of stream: unclosed JSON object missing closing '}'.",
      rawText: pending.trim(),
    };
  }
}

/**
 * Parses streamed JSON step objects from a stream.
 * Strips surrounding Markdown code fences first, then extracts brace-balanced
 * JSON objects across lines and chunk boundaries.
 * Reports malformed JSON or unclosed objects per item without stopping valid later items.
 */
export async function* parseStreamedSteps(
  chunks: AsyncIterable<string> | Iterable<string>
): AsyncGenerator<ParsedStreamItem, void, unknown> {
  const fenceErrors: FencePreprocessItem[] = [];

  async function* strippedTextStream(): AsyncGenerator<string, void, unknown> {
    for await (const item of preprocessMarkdownFences(chunks)) {
      if (item.error) {
        fenceErrors.push(item);
      } else if (item.line !== undefined) {
        yield item.line + "\n";
      }
    }
  }

  for await (const extracted of extractBraceBalancedObjects(strippedTextStream())) {
    if (extracted.error) {
      yield {
        error: extracted.error,
        rawLine: extracted.rawText,
      };
      continue;
    }

    const trimmed = extracted.objectText?.trim();
    if (!trimmed) continue;

    try {
      const step = JSON.parse(trimmed) as SceneStep;
      yield { step, rawLine: trimmed };
    } catch (err: any) {
      yield {
        error: `Malformed JSON on line: ${err.message}`,
        rawLine: trimmed,
      };
    }
  }

  for (const fenceErr of fenceErrors) {
    yield {
      error: fenceErr.error ?? "Markdown code fence error.",
      rawLine: fenceErr.rawLine ?? "",
    };
  }
}

/**
 * Default maximum retry attempts permitted per invalid step.
 */
export const DEFAULT_MAX_RETRIES_PER_STEP = 3;
export const DEFAULT_INITIAL_MAX_TOKENS = 8192;
export const MAX_COMPLETION_TOKENS_CAP = 65536;

export function isIncompleteOutputError(err: unknown): boolean {
  if (!err || typeof err !== "object") {
    return false;
  }
  const candidate = err as { code?: unknown; name?: unknown; message?: unknown };
  if (
    candidate.code === "incomplete_output" ||
    candidate.name === "IncompleteOutputError"
  ) {
    return true;
  }
  if (
    typeof candidate.message === "string" &&
    candidate.message.toLowerCase().includes("incomplete_output")
  ) {
    return true;
  }
  return false;
}

function isUnclosedJsonErrorMessage(message?: string): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return lower.includes("unclosed json object") || lower.includes("incomplete_output");
}

function validateRetryStepShape(step: unknown): string[] {
  if (!step || typeof step !== "object" || Array.isArray(step)) {
    return ["Retry response must be a complete SceneStep JSON object."];
  }
  const obj = step as Partial<SceneStep>;
  const errors: string[] = [];
  if (typeof obj.stepNumber !== "number" || !Number.isFinite(obj.stepNumber) || obj.stepNumber < 1) {
    errors.push(`Retry step missing required positive integer 'stepNumber'.`);
  }
  if (typeof obj.title !== "string" || obj.title.trim() === "") {
    errors.push(`Retry step missing required non-empty string 'title'.`);
  }
  if (!Array.isArray(obj.parts) || obj.parts.length === 0) {
    errors.push(`Retry step missing non-empty 'parts' array.`);
  } else {
    obj.parts.forEach((p, idx) => {
      if (!p || typeof p !== "object" || typeof (p as any).id !== "string" || (p as any).id.trim() === "") {
        errors.push(`Retry step parts[${idx}] missing required non-empty string 'id'.`);
      }
    });
  }
  return errors;
}

function buildStepResponseFormat(schema: unknown): Record<string, unknown> | undefined {
  if (!schema || typeof schema !== "object") {
    return undefined;
  }
  const rec = schema as { definitions?: { SceneStep?: Record<string, unknown> } };
  if (!rec.definitions?.SceneStep) {
    return undefined;
  }
  return {
    type: "json_schema",
    json_schema: {
      name: "scene_step",
      strict: false,
      schema: {
        ...rec.definitions.SceneStep,
        definitions: rec.definitions,
      },
    },
  };
}

export interface LoggedRetry {
  stepNumber: number;
  attempt: number;
  errors: string[];
  retryPrompt: string;
}

export interface RetryPromptInput {
  originalRequest: string;
  stepNumber: number;
  stepTitle?: string;
  invalidStep?: unknown;
  errors: string[];
  previousSteps: SceneStep[];
  schema?: unknown;
}

const CONCRETE_STEP_EXAMPLE = {
  stepNumber: 2,
  title: "Attach Top Block",
  description: "Mount the upper block flush on the top face of the base block.",
  cameraPreset: { distance: 600, phi: 1.0, theta: 0.6 },
  parts: [
    {
      id: "top_block",
      name: "Top Block",
      primitive: "box",
      dimensions: { width: 60, height: 40, depth: 60 },
      attach: { to: "base_block", face: "top", offset: [0, 0] },
      rotation: { x: 0, y: 0, z: 0 },
      color: "tan",
      material: "oak",
      step: 2,
      qty: 1,
    },
  ],
};

function summarizePlacementFailures(errors: readonly string[]): string[] {
  const summaries: string[] = [];
  for (const err of errors) {
    const match = err.match(
      /^Part '([^']+)' attachment failed \(target '([^']+)', face '([^']+)'\): (.+?)\.?$/
    );
    if (match) {
      summaries.push(
        `  - Part ID: ${match[1]} | Target ID: ${match[2]} | Requested Face: ${match[3]} | Reason: ${match[4]}`
      );
    }
  }
  return summaries;
}

/**
 * Builds a targeted retry prompt restating exact step number, title, already-used part IDs,
 * schema definition, concrete example, and exact validator error messages.
 */
export function buildRetryPrompt(input: RetryPromptInput): string {
  const errorsFormatted = input.errors.map((e) => `  - ${e}`).join("\n");
  const placementSummaries = summarizePlacementFailures(input.errors);
  const invalidJson = input.invalidStep
    ? JSON.stringify(input.invalidStep, null, 2)
    : "(Unparseable JSON)";

  const titleFromInvalid =
    input.invalidStep &&
    typeof input.invalidStep === "object" &&
    typeof (input.invalidStep as { title?: unknown }).title === "string" &&
    (input.invalidStep as { title: string }).title.trim() !== ""
      ? (input.invalidStep as { title: string }).title.trim()
      : undefined;
  const resolvedTitle = input.stepTitle ?? titleFromInvalid ?? `Step ${input.stepNumber}`;

  const usedIds: string[] = [];
  for (const prev of input.previousSteps) {
    if (Array.isArray(prev.parts)) {
      for (const p of prev.parts) {
        if (p && typeof p.id === "string" && !usedIds.includes(p.id)) {
          usedIds.push(p.id);
        }
      }
    }
  }
  const usedIdsText = usedIds.length > 0 ? usedIds.join(", ") : "(none)";

  const lines = [
    `step ${input.stepNumber} failed validation with the following errors:`,
    errorsFormatted,
    ...(placementSummaries.length > 0
      ? ["", "Placement / Fit Check Failures:", ...placementSummaries]
      : []),
    "",
    `Original Request: ${input.originalRequest}`,
    `Required stepNumber: ${input.stepNumber}`,
    `Required step title: ${resolvedTitle}`,
    `Part IDs already used in earlier steps (available as attach targets; do NOT reuse these IDs for new parts): ${usedIdsText}`,
    "",
    "Invalid step input received:",
    invalidJson,
  ];

  if (input.schema && Object.keys(input.schema as object).length > 0) {
    lines.push("", "=== TARGET SCHEMA ===", JSON.stringify(input.schema, null, 2));
  }

  lines.push(
    "",
    "=== EXAMPLE VALID STEP OBJECT ===",
    JSON.stringify(CONCRETE_STEP_EXAMPLE, null, 2),
    "",
    "For every non-base part, describe its face relationship using 'attach' ({ \"to\": \"<earlier part id>\", \"face\": \"top|bottom|left|right|front|back\", \"offset\": [u, v] }) instead of supplying absolute {x, y, z} position values.",
    "Ensure the object includes stepNumber, title, and a non-empty parts array where every part includes id, primitive, dimensions, rotation, color, material, step, qty, and either attach (preferred) or position (step 1 base parts only).",
    `Return one complete JSON step object for step ${input.stepNumber}, nothing else.`
  );

  return lines.join("\n");
}

export interface ContinuationPromptInput {
  originalRequest: string;
  nextStepNumber: number;
  missingErrors: string[];
  previousSteps: SceneStep[];
  schema?: unknown;
  emptyStepNumbers?: number[];
}

/**
 * Builds a continuation prompt asking the model to emit the missing steps
 * needed to complete all planned part groups and structural closures.
 */
export function buildContinuationPrompt(input: ContinuationPromptInput): string {
  const errorsFormatted = input.missingErrors.map((e) => `  - ${e}`).join("\n");
  const usedIds: string[] = [];
  const stepSummaries = input.previousSteps.map((prev) => {
    const partNames = Array.isArray(prev.parts)
      ? prev.parts.map((p) => {
          if (p && typeof p.id === "string" && !usedIds.includes(p.id)) {
            usedIds.push(p.id);
          }
          return p?.name || p?.id || "unnamed";
        })
      : [];
    return `  - Step ${prev.stepNumber} (${prev.title}): ${
      partNames.length > 0 ? partNames.join(", ") : "(empty parts: [])"
    }`;
  });

  const emptySteps = input.emptyStepNumbers ?? [];
  const directiveLine =
    emptySteps.length > 0
      ? `Steps [${emptySteps.join(", ")}] currently have empty parts ([]). Emit replacement newline-delimited JSON SceneStep object(s) for step(s) [${emptySteps.join(", ")}] so every step after step 1 adds at least one new part.`
      : `Continue from step ${input.nextStepNumber} and emit newline-delimited JSON SceneStep objects for the remaining missing components needed to finish the build.`;

  const lines = [
    "The generated 3D build stopped early or left assembly steps empty and is incomplete:",
    errorsFormatted,
    "",
    `Original Request: ${input.originalRequest}`,
    "Steps already generated:",
    ...(stepSummaries.length > 0 ? stepSummaries : ["  - (none)"]),
    `Part IDs already used in earlier steps (do NOT reuse these): ${
      usedIds.length > 0 ? usedIds.join(", ") : "(none)"
    }`,
  ];

  if (input.schema && Object.keys(input.schema as object).length > 0) {
    lines.push("", "=== TARGET SCHEMA ===", JSON.stringify(input.schema, null, 2));
  }

  lines.push(
    "",
    "=== EXAMPLE VALID STEP OBJECT ===",
    JSON.stringify(CONCRETE_STEP_EXAMPLE, null, 2),
    "",
    directiveLine,
    "Every step after step 1 MUST add at least one new part in 'parts' (do NOT emit parts: [] after step 1). Introduce parts in the step where they are assembled, not all in step 1.",
    "Use 'attach' ({ \"to\": \"<earlier part id>\", \"face\": \"top|bottom|left|right|front|back\", \"offset\": [u, v] }) for all parts after the base set; dimensions stay in MILLIMETERS and optional attach.offset is in cm.",
    "Do not wrap lines in markdown code blocks."
  );

  return lines.join("\n");
}

export interface GenerateSceneOptions {
  maxRetriesPerStep?: number;
  schema?: unknown;
  primitiveTable?: Record<string, Record<string, DimensionBound>>;
  paletteNames?: readonly string[];
  onStep?: (
    step: SceneStep | undefined,
    status: "valid" | "invalid",
    errors?: string[]
  ) => void;
  onRetry?: (
    stepNumber: number,
    attempt: number,
    errors: string[],
    retryPrompt: string
  ) => void;
}

export interface GenerateSceneResult {
  success: boolean;
  steps: SceneStep[];
  error?: string;
  retriesLogged: LoggedRetry[];
}

/**
 * Coordinates generation of assembly steps from a model client.
 * Validates each step incrementally, emits valid/invalid events,
 * and triggers targeted retries with exact validation errors up to maxRetriesPerStep.
 */
export async function generateScene(
  request: string,
  client: ModelClient,
  options: GenerateSceneOptions = {}
): Promise<GenerateSceneResult> {
  const maxRetries = options.maxRetriesPerStep ?? DEFAULT_MAX_RETRIES_PER_STEP;
  const primitiveTable = options.primitiveTable ?? PRIMITIVE_BOUNDS;
  const validationBounds = convertPrimitiveBoundsToViewerUnits(primitiveTable);
  const paletteNames = options.paletteNames ?? ALLOWED_PALETTE_NAMES;
  const schema = options.schema ?? {};
  const retryResponseFormat = buildStepResponseFormat(schema);

  const validSteps: SceneStep[] = [];
  const retriesLogged: LoggedRetry[] = [];
  const seenPartIds = new Set<string>();
  const completedStepNumbers = new Set<number>();

  const getPriorStepsFor = (stepObj: SceneStep | undefined): SceneStep[] => {
    const stepNum =
      stepObj && typeof stepObj.stepNumber === "number" && Number.isFinite(stepObj.stepNumber)
        ? stepObj.stepNumber
        : validSteps.length + 1;
    return validSteps.filter((s) => s.stepNumber < stepNum);
  };

  const getStepValidationContext = (stepObj: SceneStep) => {
    const priorSteps = getPriorStepsFor(stepObj);
    const priorParts = priorSteps.flatMap((s) =>
      Array.isArray(s.parts) ? s.parts : []
    );
    return {
      seenPartIds,
      priorParts,
      isBaseStep: priorParts.length === 0,
      primitiveTable: validationBounds,
      unitLabel: "cm",
    };
  };

  // Model input dimensions (and optional step-1 base positions) are in millimeters;
  // divide once by MM_PER_VIEWER_UNIT (10), solve any `attach` faces into viewer positions,
  // and clamp cameraPreset.distance against cumulative visible steps.
  const normalizeParsedStep = (rawStep: SceneStep): SceneStep =>
    normalizeStepToViewerUnits(rawStep, getPriorStepsFor(rawStep));

  const initialPrompt = buildPrompt(request, schema, primitiveTable, paletteNames);
  let initialMaxTokens = DEFAULT_INITIAL_MAX_TOKENS;

  const recordValidStep = (step: SceneStep, replaceStepNumbers?: Set<number>): void => {
    const existingIdx = validSteps.findIndex((s) => s.stepNumber === step.stepNumber);
    if (existingIdx >= 0 && replaceStepNumbers?.has(step.stepNumber)) {
      validSteps[existingIdx] = step;
      replaceStepNumbers.delete(step.stepNumber);
    } else {
      validSteps.push(step);
    }
    completedStepNumbers.add(step.stepNumber);
    options.onStep?.(step, "valid");
  };

  const consumeStream = async (
    promptText: string,
    maxTokensForStream: number,
    replaceStepNumbers?: Set<number>
  ): Promise<
    | { status: "ok" }
    | { status: "incomplete_stream"; reason: string }
    | { status: "failed"; result: GenerateSceneResult }
  > => {
    try {
      const stream = client.generateStream(promptText, {
        maxTokens: maxTokensForStream,
      });

      for await (const item of parseStreamedSteps(stream)) {
        const isReplacement =
          item.step &&
          typeof item.step.stepNumber === "number" &&
          Boolean(replaceStepNumbers?.has(item.step.stepNumber));
        if (
          item.step &&
          typeof item.step.stepNumber === "number" &&
          completedStepNumbers.has(item.step.stepNumber) &&
          !isReplacement
        ) {
          continue;
        }

        if (item.error && isUnclosedJsonErrorMessage(item.error)) {
          return { status: "incomplete_stream", reason: item.error };
        }

        let stepToValidate = item.step
          ? normalizeParsedStep(item.step)
          : undefined;
        let isValid = false;
        let validationErrors: string[] = [];

        if (item.error) {
          validationErrors = [item.error];
        } else if (stepToValidate) {
          validationErrors = validateStep(
            stepToValidate,
            getStepValidationContext(stepToValidate)
          );
          if (
            isReplacement &&
            (!Array.isArray(stepToValidate.parts) || stepToValidate.parts.length === 0)
          ) {
            validationErrors.push(
              `Step ${stepToValidate.stepNumber} must add at least one part (parts cannot be empty after step 1).`
            );
          }
          if (validationErrors.length === 0) {
            isValid = true;
            recordValidStep(stepToValidate, replaceStepNumbers);
          }
        }

        if (!isValid) {
          options.onStep?.(stepToValidate, "invalid", validationErrors);

          let attempt = 0;
          let resolved = false;
          let stepRetryMaxTokens = maxTokensForStream;
          const targetStepNum =
            stepToValidate && typeof stepToValidate.stepNumber === "number"
              ? stepToValidate.stepNumber
              : validSteps.length + 1;
          const targetStepTitle =
            stepToValidate &&
            typeof stepToValidate.title === "string" &&
            stepToValidate.title.trim() !== ""
              ? stepToValidate.title
              : undefined;

          let useSameRetryPrompt = false;
          let lastRetryPrompt = "";

          while (attempt < maxRetries) {
            attempt++;

            const retryPrompt =
              useSameRetryPrompt && lastRetryPrompt
                ? lastRetryPrompt
                : buildRetryPrompt({
                    originalRequest: request,
                    stepNumber: targetStepNum,
                    stepTitle: targetStepTitle,
                    invalidStep: stepToValidate,
                    errors: validationErrors,
                    previousSteps: validSteps,
                    schema,
                  });
            lastRetryPrompt = retryPrompt;
            useSameRetryPrompt = false;

            retriesLogged.push({
              stepNumber: targetStepNum,
              attempt,
              errors: [...validationErrors],
              retryPrompt,
            });

            options.onRetry?.(targetStepNum, attempt, validationErrors, retryPrompt);

            let retriedStep: SceneStep | undefined = undefined;
            let retryError: string | undefined = undefined;
            let retryIncomplete = false;

            try {
              for await (const retryItem of parseStreamedSteps(
                client.generateStream(retryPrompt, {
                  maxTokens: stepRetryMaxTokens,
                  responseFormat: retryResponseFormat,
                })
              )) {
                if (retryItem.error) {
                  retryError = retryItem.error;
                  if (isUnclosedJsonErrorMessage(retryItem.error)) {
                    retryIncomplete = true;
                  }
                } else if (retryItem.step) {
                  retriedStep = normalizeParsedStep(retryItem.step);
                  break;
                }
              }
            } catch (retryStreamErr: unknown) {
              if (isIncompleteOutputError(retryStreamErr)) {
                retryIncomplete = true;
                retryError =
                  retryStreamErr instanceof Error
                    ? retryStreamErr.message
                    : "incomplete_output";
              } else {
                throw retryStreamErr;
              }
            }

            if (retryIncomplete && !retriedStep) {
              validationErrors = [retryError ?? "incomplete_output"];
              options.onStep?.(undefined, "invalid", validationErrors);
              stepRetryMaxTokens = Math.min(
                MAX_COMPLETION_TOKENS_CAP,
                stepRetryMaxTokens * 2
              );
              useSameRetryPrompt = true;
              continue;
            }

            if (retryError && !retriedStep) {
              validationErrors = [retryError];
              options.onStep?.(undefined, "invalid", validationErrors);
            } else if (retriedStep) {
              stepToValidate = retriedStep;
              const shapeErrors = validateRetryStepShape(retriedStep);
              if (shapeErrors.length > 0) {
                validationErrors = shapeErrors;
                options.onStep?.(retriedStep, "invalid", validationErrors);
                continue;
              }
              validationErrors = validateStep(
                retriedStep,
                getStepValidationContext(retriedStep)
              );
              if (
                isReplacement &&
                (!Array.isArray(retriedStep.parts) || retriedStep.parts.length === 0)
              ) {
                validationErrors.push(
                  `Step ${retriedStep.stepNumber} must add at least one part (parts cannot be empty after step 1).`
                );
              }
              if (validationErrors.length === 0) {
                resolved = true;
                recordValidStep(retriedStep, replaceStepNumbers);
                break;
              } else {
                options.onStep?.(retriedStep, "invalid", validationErrors);
              }
            } else {
              validationErrors = ["Retry produced an empty response."];
              options.onStep?.(undefined, "invalid", validationErrors);
            }
          }

          if (!resolved) {
            return {
              status: "failed",
              result: {
                success: false,
                steps: validSteps,
                error: `Step ${targetStepNum} failed validation after ${maxRetries} retries: ${validationErrors.join("; ")}`,
                retriesLogged,
              },
            };
          }
        }
      }
      return { status: "ok" };
    } catch (streamErr: unknown) {
      if (isIncompleteOutputError(streamErr)) {
        return {
          status: "incomplete_stream",
          reason:
            streamErr instanceof Error ? streamErr.message : "incomplete_output",
        };
      }
      throw streamErr;
    }
  };

  for (let streamAttempt = 0; streamAttempt <= maxRetries; streamAttempt++) {
    const outcome = await consumeStream(initialPrompt, initialMaxTokens);
    if (outcome.status === "failed") {
      return outcome.result;
    }
    if (outcome.status === "ok") {
      break;
    }

    const nextStepNum = validSteps.length + 1;
    options.onStep?.(undefined, "invalid", [outcome.reason]);

    if (streamAttempt >= maxRetries) {
      return {
        success: false,
        steps: validSteps,
        error: `Step ${nextStepNum} failed with incomplete_output after ${maxRetries} retries: ${outcome.reason}`,
        retriesLogged,
      };
    }

    initialMaxTokens = Math.min(MAX_COMPLETION_TOKENS_CAP, initialMaxTokens * 2);
    retriesLogged.push({
      stepNumber: nextStepNum,
      attempt: streamAttempt + 1,
      errors: [outcome.reason],
      retryPrompt: initialPrompt,
    });
    options.onRetry?.(nextStepNum, streamAttempt + 1, [outcome.reason], initialPrompt);
  }

  // Retry missing or empty assembly steps if completeness checks report issues
  for (let contAttempt = 1; contAttempt <= maxRetries && validSteps.length > 0; contAttempt++) {
    const completenessErrors = checkSceneCompleteness({ steps: validSteps });
    if (completenessErrors.length === 0) {
      break;
    }

    const emptyStepNumbers = validSteps
      .slice(1)
      .filter((s) => !Array.isArray(s.parts) || s.parts.length === 0)
      .map((s) => s.stepNumber);
    const nextStepNum =
      emptyStepNumbers.length > 0 ? emptyStepNumbers[0] : validSteps.length + 1;
    const continuationPrompt = buildContinuationPrompt({
      originalRequest: request,
      nextStepNumber: nextStepNum,
      missingErrors: completenessErrors,
      previousSteps: validSteps,
      schema,
      emptyStepNumbers,
    });

    retriesLogged.push({
      stepNumber: nextStepNum,
      attempt: contAttempt,
      errors: [...completenessErrors],
      retryPrompt: continuationPrompt,
    });
    options.onRetry?.(nextStepNum, contAttempt, completenessErrors, continuationPrompt);

    const replaceStepSet =
      emptyStepNumbers.length > 0 ? new Set<number>(emptyStepNumbers) : undefined;
    const contOutcome = await consumeStream(
      continuationPrompt,
      initialMaxTokens,
      replaceStepSet
    );
    if (contOutcome.status === "failed") {
      return contOutcome.result;
    }
    if (contOutcome.status === "incomplete_stream") {
      initialMaxTokens = Math.min(MAX_COMPLETION_TOKENS_CAP, initialMaxTokens * 2);
    }
  }

  if (validSteps.length > 0) {
    const sceneErrors = validateScene(
      { schemaVersion: 1, steps: validSteps },
      { primitiveTable: validationBounds, unitLabel: "cm" }
    );
    if (sceneErrors.length > 0) {
      return {
        success: false,
        steps: validSteps,
        error: sceneErrors.join("; "),
        retriesLogged,
      };
    }
  }

  return {
    success: true,
    steps: validSteps,
    retriesLogged,
  };
}
