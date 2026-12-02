import * as THREE from 'three';
import { solveSceneAttachments, getPartWorldAabb, computeAttachFaceNormalGap } from '../src/placement.ts';
import { validateScene, checkSceneFit, PRIMITIVE_BOUNDS } from '../src/sceneValidator.ts';
import { VIEWER_PRIMITIVE_BOUNDS } from '../src/sceneUnits.ts';
import { buildPrompt, buildRetryPrompt, generateScene, FakeModelClient, ALLOWED_PALETTE_NAMES } from '../src/generatePipeline.ts';
import { buildSceneModel } from '../src/three-scene.ts';
import { DESK_SCENE } from '../src/fixtures/desk.scene.ts';

function makeBoxPart(overrides) {
  return {
    id: 'box',
    name: 'Box',
    primitive: 'box',
    dimensions: { width: 10, height: 10, depth: 10 },
    rotation: { x: 0, y: 0, z: 0 },
    color: 'tan',
    material: 'oak',
    step: 1,
    qty: 1,
    ...overrides,
  };
}

async function runTests() {
  const results = {};

  // 1. Solver: box on top of box via "top" face lands at the expected position
  {
    const scene = {
      schemaVersion: 1,
      steps: [
        {
          stepNumber: 1,
          title: 'Base Box',
          parts: [
            makeBoxPart({
              id: 'base_box',
              dimensions: { width: 10, height: 10, depth: 10 },
              position: { x: 0, y: 5, z: 0 },
              step: 1,
            }),
          ],
        },
        {
          stepNumber: 2,
          title: 'Top Box',
          parts: [
            makeBoxPart({
              id: 'top_box',
              dimensions: { width: 4, height: 6, depth: 4 },
              attach: { to: 'base_box', face: 'top' },
              step: 2,
            }),
          ],
        },
      ],
    };

    const solved = solveSceneAttachments(scene);
    const basePart = solved.scene.steps[0].parts[0];
    const topPart = solved.scene.steps[1].parts[0];
    const baseAabb = getPartWorldAabb(basePart);
    const topAabb = getPartWorldAabb(topPart);
    const gap = computeAttachFaceNormalGap(topAabb, baseAabb, 'top');

    results.boxOnTop = {
      errorCount: solved.errors.length,
      position: topPart.position,
      gap,
      valid:
        solved.errors.length === 0 &&
        topPart.position?.x === 0 &&
        topPart.position?.y === 13 &&
        topPart.position?.z === 0 &&
        gap === 0,
    };
  }

  // 2. Solver: offset moves the part in the face plane only (horizontal & vertical faces)
  {
    const scene = {
      schemaVersion: 1,
      steps: [
        {
          stepNumber: 1,
          title: 'Base Block',
          parts: [
            makeBoxPart({
              id: 'core',
              dimensions: { width: 20, height: 10, depth: 12 },
              position: { x: 4, y: 5, z: -2 },
              step: 1,
            }),
          ],
        },
        {
          stepNumber: 2,
          title: 'Offset Attachments',
          parts: [
            // top face: normal is +Y (10 + 1 = 11); [u, v] = [x, z] shifts to (4 + 3, 11, -2 - 2.5)
            makeBoxPart({
              id: 'cap_top',
              dimensions: { width: 4, height: 2, depth: 4 },
              attach: { to: 'core', face: 'top', offset: [3, -2.5] },
              step: 2,
            }),
            // right face: normal is +X (4 + 10 + 1.5 = 15.5); [u, v] = [z, y] shifts to (15.5, 5 - 1, -2 + 2)
            makeBoxPart({
              id: 'side_panel',
              dimensions: { width: 3, height: 6, depth: 4 },
              attach: { to: 'core', face: 'right', offset: [2, -1] },
              step: 2,
            }),
            // front face: normal is +Z (-2 + 6 + 0.5 = 4.5); [u, v] = [x, y] shifts to (4 - 5, 5 + 1.5, 4.5)
            makeBoxPart({
              id: 'front_plate',
              dimensions: { width: 6, height: 3, depth: 1 },
              attach: { to: 'core', face: 'front', offset: [-5, 1.5] },
              step: 2,
            }),
          ],
        },
      ],
    };

    const solved = solveSceneAttachments(scene);
    const core = solved.scene.steps[0].parts[0];
    const [cap, side, front] = solved.scene.steps[1].parts;
    const coreAabb = getPartWorldAabb(core);
    const capGap = computeAttachFaceNormalGap(getPartWorldAabb(cap), coreAabb, 'top');
    const sideGap = computeAttachFaceNormalGap(getPartWorldAabb(side), coreAabb, 'right');
    const frontGap = computeAttachFaceNormalGap(getPartWorldAabb(front), coreAabb, 'front');

    results.offsetInPlaneOnly = {
      errorCount: solved.errors.length,
      capPos: cap.position,
      sidePos: side.position,
      frontPos: front.position,
      gaps: [capGap, sideGap, frontGap],
      valid:
        solved.errors.length === 0 &&
        cap.position?.x === 7 &&
        cap.position?.y === 11 &&
        cap.position?.z === -4.5 &&
        side.position?.x === 15.5 &&
        side.position?.y === 4 &&
        side.position?.z === 0 &&
        front.position?.x === -1 &&
        front.position?.y === 6.5 &&
        front.position?.z === 4.5 &&
        capGap === 0 &&
        sideGap === 0 &&
        frontGap === 0,
    };
  }

  // 3. Solver: cycle, forward reference, and unknown target are rejected
  {
    const cycleScene = {
      schemaVersion: 1,
      steps: [
        {
          stepNumber: 1,
          title: 'Cycle Step',
          parts: [
            makeBoxPart({ id: 'a', attach: { to: 'b', face: 'right' }, step: 1 }),
            makeBoxPart({ id: 'b', attach: { to: 'a', face: 'left' }, step: 1 }),
          ],
        },
      ],
    };
    const cycleResult = solveSceneAttachments(cycleScene);

    const unknownScene = {
      schemaVersion: 1,
      steps: [
        {
          stepNumber: 1,
          title: 'Base',
          parts: [makeBoxPart({ id: 'base', position: { x: 0, y: 5, z: 0 }, step: 1 })],
        },
        {
          stepNumber: 2,
          title: 'Unknown Target',
          parts: [makeBoxPart({ id: 'shelf', attach: { to: 'ghost_panel', face: 'top' }, step: 2 })],
        },
      ],
    };
    const unknownResult = solveSceneAttachments(unknownScene);
    const unknownSceneValidationErrors = validateScene(unknownScene, {
      primitiveTable: VIEWER_PRIMITIVE_BOUNDS,
      unitLabel: 'cm',
    });

    const forwardScene = {
      schemaVersion: 1,
      steps: [
        {
          stepNumber: 1,
          title: 'Forward Ref',
          parts: [makeBoxPart({ id: 'early', attach: { to: 'later', face: 'top' }, step: 1 })],
        },
        {
          stepNumber: 2,
          title: 'Base Later',
          parts: [makeBoxPart({ id: 'later', position: { x: 0, y: 5, z: 0 }, step: 2 })],
        },
      ],
    };
    const forwardResult = solveSceneAttachments(forwardScene);

    results.cycleAndUnknownRejected = {
      cycleErrors: cycleResult.errors.map((e) => e.message),
      unknownErrors: unknownResult.errors.map((e) => e.message),
      forwardErrors: forwardResult.errors.map((e) => e.message),
      valid:
        cycleResult.errors.some((e) => /cycle/i.test(e.message) && e.partId === 'a') &&
        unknownResult.errors.some(
          (e) =>
            e.partId === 'shelf' &&
            e.targetId === 'ghost_panel' &&
            e.face === 'top' &&
            /unknown/i.test(e.message)
        ) &&
        unknownSceneValidationErrors.some((m) => m.includes('shelf') && m.includes('ghost_panel') && m.includes('top')) &&
        forwardResult.errors.some((e) => e.partId === 'early' && e.targetId === 'later'),
    };
  }

  // 4. Fit check: attached parts always pass; absolute part floating 3 cm from all others is rejected
  {
    const stoolAttachedScene = {
      schemaVersion: 1,
      steps: [
        {
          stepNumber: 1,
          title: 'Legs',
          description: 'Place four stool legs and prepare the seat.',
          parts: [
            { id: 'leg_1', primitive: 'cylinder', dimensions: { radius: 2, height: 40 }, position: { x: -12, y: 20, z: -12 }, rotation: { x: 0, y: 0, z: 0 }, color: 'brown', material: 'oak', step: 1, qty: 1 },
            { id: 'leg_2', primitive: 'cylinder', dimensions: { radius: 2, height: 40 }, position: { x: 12, y: 20, z: -12 }, rotation: { x: 0, y: 0, z: 0 }, color: 'brown', material: 'oak', step: 1, qty: 1 },
            { id: 'leg_3', primitive: 'cylinder', dimensions: { radius: 2, height: 40 }, position: { x: -12, y: 20, z: 12 }, rotation: { x: 0, y: 0, z: 0 }, color: 'brown', material: 'oak', step: 1, qty: 1 },
            { id: 'leg_4', primitive: 'cylinder', dimensions: { radius: 2, height: 40 }, position: { x: 12, y: 20, z: 12 }, rotation: { x: 0, y: 0, z: 0 }, color: 'brown', material: 'oak', step: 1, qty: 1 },
          ],
        },
        {
          stepNumber: 2,
          title: 'Seat',
          description: 'Attach seat on top of legs.',
          parts: [
            makeBoxPart({
              id: 'seat',
              dimensions: { width: 30, height: 3, depth: 30 },
              attach: { to: 'leg_1', face: 'top', offset: [12, 12] },
              step: 2,
            }),
          ],
        },
      ],
    };
    const attachedErrors = validateScene(stoolAttachedScene, {
      primitiveTable: VIEWER_PRIMITIVE_BOUNDS,
      unitLabel: 'cm',
    });
    const attachedFitErrors = checkSceneFit(stoolAttachedScene, { unitLabel: 'cm' });

    // Floating 3 cm above base_box in step 2 (base y=[0, 10], floating box y=[13, 17] -> 3 cm air gap)
    const floatingSceneCm = {
      schemaVersion: 1,
      steps: [
        {
          stepNumber: 1,
          title: 'Base Box',
          parts: [
            makeBoxPart({
              id: 'base_box',
              dimensions: { width: 10, height: 10, depth: 10 },
              position: { x: 0, y: 5, z: 0 },
              step: 1,
            }),
          ],
        },
        {
          stepNumber: 2,
          title: 'Floating Box',
          parts: [
            makeBoxPart({
              id: 'floater',
              dimensions: { width: 4, height: 4, depth: 4 },
              position: { x: 0, y: 15, z: 0 },
              step: 2,
            }),
          ],
        },
      ],
    };
    const floatingErrors = validateScene(floatingSceneCm, {
      primitiveTable: VIEWER_PRIMITIVE_BOUNDS,
      unitLabel: 'cm',
    });

    results.fitCheck = {
      attachedErrors,
      attachedFitErrors,
      floatingErrors,
      valid:
        attachedErrors.length === 0 &&
        attachedFitErrors.length === 0 &&
        floatingErrors.some(
          (e) => e.includes('floater') && /3\s*cm/i.test(e) && /attach/i.test(e)
        ),
    };
  }

  // 5. Prompt & retry prompt checks (general, two-box + stool examples, no bookcase-specific geometry, no "fix coordinates")
  {
    const prompt = buildPrompt('build a storage box', {}, PRIMITIVE_BOUNDS, ALLOWED_PALETTE_NAMES);
    const hasTwoBoxExample = prompt.includes('base_box') && prompt.includes('top_box') && prompt.includes('"attach"');
    const hasStoolExample = prompt.includes('leg_1') && prompt.includes('seat');
    const noBookcaseGeometry = !/bookcase/i.test(prompt);

    const retryClient = new FakeModelClient([
      [
        JSON.stringify({
          stepNumber: 1,
          title: 'Base',
          parts: [
            {
              id: 'base_block',
              primitive: 'box',
              dimensions: { width: 100, height: 100, depth: 100 },
              position: { x: 0, y: 50, z: 0 },
              rotation: { x: 0, y: 0, z: 0 },
              color: 'tan',
              material: 'oak',
              step: 1,
              qty: 1,
            },
          ],
        }) + '\n',
        JSON.stringify({
          stepNumber: 2,
          title: 'Add Lid',
          parts: [
            {
              id: 'lid_block',
              primitive: 'box',
              dimensions: { width: 100, height: 20, depth: 100 },
              attach: { to: 'wrong_target', face: 'top', offset: [0, 0] },
              rotation: { x: 0, y: 0, z: 0 },
              color: 'tan',
              material: 'oak',
              step: 2,
              qty: 1,
            },
          ],
        }) + '\n',
      ],
      [
        JSON.stringify({
          stepNumber: 2,
          title: 'Add Lid',
          parts: [
            {
              id: 'lid_block',
              primitive: 'box',
              dimensions: { width: 100, height: 20, depth: 100 },
              attach: { to: 'base_block', face: 'top', offset: [0, 0] },
              rotation: { x: 0, y: 0, z: 0 },
              color: 'tan',
              material: 'oak',
              step: 2,
              qty: 1,
            },
          ],
        }) + '\n',
      ],
    ]);
    const retryRes = await generateScene('build a box with lid', retryClient);
    const retryPromptText = retryRes.retriesLogged[0]?.retryPrompt ?? '';
    const manualRetry = buildRetryPrompt({
      originalRequest: 'build a box with lid',
      stepNumber: 2,
      stepTitle: 'Add Lid',
      errors: ["Part 'lid_block' attachment failed (target 'wrong_target', face 'top'): unknown target part ID 'wrong_target'."],
      previousSteps: [],
    });

    results.promptAndRetry = {
      hasTwoBoxExample,
      hasStoolExample,
      noBookcaseGeometry,
      retrySuccess: retryRes.success,
      retrySolvedY: retryRes.steps[1]?.parts?.[0]?.position?.y,
      valid:
        hasTwoBoxExample &&
        hasStoolExample &&
        noBookcaseGeometry &&
        retryRes.success &&
        retryRes.retriesLogged.length === 1 &&
        retryPromptText.includes('lid_block') &&
        retryPromptText.includes('wrong_target') &&
        retryPromptText.includes('top') &&
        /unknown target/i.test(retryPromptText) &&
        !/fix coordinates/i.test(manualRetry) &&
        !/instead of supplying absolute/i.test(manualRetry) === false,
    };
  }

  // 6. Desk fixture still renders and passes validation
  {
    const deskValidationErrors = validateScene(DESK_SCENE);
    const deskModel = buildSceneModel(DESK_SCENE);
    const deskBox = new THREE.Box3().setFromObject(deskModel.rootGroup);
    results.deskFixture = {
      validationErrors: deskValidationErrors,
      meshCount: deskModel.allInteractiveMeshes.length,
      valid:
        deskValidationErrors.length === 0 &&
        deskModel.allInteractiveMeshes.length === 24 &&
        Number.isFinite(deskBox.min.x) &&
        Number.isFinite(deskBox.max.x),
    };
  }

  results.passed = Object.values(results).every((r) => r && r.valid === true);
  process.stdout.write(JSON.stringify(results, null, 2));
  if (!results.passed) process.exit(1);
}

runTests().catch((err) => {
  process.stderr.write(String(err) + '\n');
  process.exit(1);
});
