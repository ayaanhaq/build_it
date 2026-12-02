import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startGenerateServer, buildSafeCheckerEnv } from "../server/generateServer.ts";
import { FakeModelClient } from "../src/generatePipeline.ts";
import { deriveStepsFromNetlist } from "../src/netlistSteps.ts";

const results = {
  validStreamsStepAndDone: {},
  corsAllowedAndRejected: {},
  invalidBodiesReturn400: {},
  concurrentRequestReturns429: {},
  keyRedactedAcrossEventsAndErrors: {},
  missingKeyReturns500: {},
  portEnvOverrideRespected: {},
  failedStepsWriteSanitizedFailureLog: {},
  timingEmittedAndLoggedWithoutSecrets: {},
  validSlice1NetlistStreamsFourDerivedSteps: {},
  invalidSlice1NetlistWritesLogAndStreamsNoSteps: {},
  passed: true,
};

function makeStepJson(num, titleOverride) {
  return JSON.stringify({
    stepNumber: num,
    title: titleOverride ?? `Step ${num}: Assembly Component`,
    parts: [
      {
        id: `srv_part_${num}`,
        name: `Server Part ${num}`,
        primitive: "box",
        dimensions: { width: 400, height: 25, depth: 300 },
        ...(num === 1
          ? { position: { x: 0, y: 12.5, z: 0 } }
          : { attach: { to: `srv_part_${num - 1}`, face: "top", offset: [0, 0] } }),
        rotation: { x: 0, y: 0, z: 0 },
        color: "tan",
        material: "oak",
        step: num,
        qty: 1,
      },
    ],
  });
}

function parseSseBlockList(rawText) {
  const events = [];
  const normalized = rawText.replace(/\r\n/g, "\n");
  for (const block of normalized.split("\n\n")) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    let eventName = "message";
    const dataLines = [];
    for (const line of trimmed.split("\n")) {
      if (line.startsWith("event:")) {
        eventName = line.slice("event:".length).trim();
      } else if (line.startsWith("data:")) {
        dataLines.push(line.slice("data:".length).trim());
      }
    }
    if (dataLines.length > 0) {
      events.push({
        event: eventName,
        data: JSON.parse(dataLines.join("\n")),
      });
    }
  }
  return events;
}

async function closeServer(server) {
  await new Promise((resolve) => server.close(() => resolve()));
}

async function runTests() {
  // 1. Valid request streams "step" events followed by "done"
  {
    const fakeKey = "FAKE_SERVER_KEY_VALID_111";
    const tempLogDir1 = mkdtempSync(join(tmpdir(), "build-it-timing-1-"));
    const { server, url } = await startGenerateServer({
      port: 0,
      logDir: tempLogDir1,
      env: { GEMINI_API_KEY: fakeKey },
      clientFactory: () =>
        new FakeModelClient([
          [makeStepJson(1) + "\n", makeStepJson(2) + "\n"],
        ]),
    });

    try {
      const resp = await fetch(`${url}/api/generate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:5173",
        },
        body: JSON.stringify({ request: "  build a bookcase  " }),
      });

      const bodyText = await resp.text();
      const events = parseSseBlockList(bodyText);

      const valid =
        resp.status === 200 &&
        resp.headers.get("content-type")?.includes("text/event-stream") &&
        resp.headers.get("access-control-allow-origin") === "http://localhost:5173" &&
        events.length === 3 &&
        events[0].event === "step" &&
        events[0].data.stepNumber === 1 &&
        events[1].event === "step" &&
        events[1].data.stepNumber === 2 &&
        events[2].event === "done" &&
        events[2].data.complete === true &&
        events[2].data.stepCount === 2 &&
        typeof events[2].data.timing?.totalTimeMs === "number" &&
        !bodyText.includes(fakeKey);

      results.validStreamsStepAndDone = {
        status: resp.status,
        eventNames: events.map((e) => e.event),
        doneData: events[2]?.data,
        valid,
      };
      if (!valid) results.passed = false;
    } finally {
      await closeServer(server);
      rmSync(tempLogDir1, { recursive: true, force: true });
    }
  }

  // 2. CORS preflight allowed for http://localhost:5173, other origins rejected with 403
  {
    const { server, url } = await startGenerateServer({
      port: 0,
      env: { GEMINI_API_KEY: "FAKE_CORS_KEY" },
      clientFactory: () => new FakeModelClient([[makeStepJson(1) + "\n"]]),
    });

    try {
      const preflight = await fetch(`${url}/api/generate`, {
        method: "OPTIONS",
        headers: {
          Origin: "http://localhost:5173",
        },
      });

      const evilPost = await fetch(`${url}/api/generate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://evil.example.com",
        },
        body: JSON.stringify({ request: "build a desk" }),
      });

      const wrongPortPost = await fetch(`${url}/api/generate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:3000",
        },
        body: JSON.stringify({ request: "build a desk" }),
      });

      const valid =
        preflight.status === 204 &&
        preflight.headers.get("access-control-allow-origin") === "http://localhost:5173" &&
        evilPost.status === 403 &&
        evilPost.headers.get("access-control-allow-origin") === null &&
        wrongPortPost.status === 403 &&
        wrongPortPost.headers.get("access-control-allow-origin") === null;

      results.corsAllowedAndRejected = {
        preflightStatus: preflight.status,
        evilStatus: evilPost.status,
        wrongPortStatus: wrongPortPost.status,
        valid,
      };
      if (!valid) results.passed = false;
    } finally {
      await closeServer(server);
    }
  }

  // 3. Invalid bodies return 400
  {
    const { server, url } = await startGenerateServer({
      port: 0,
      env: { GEMINI_API_KEY: "FAKE_BAD_BODY_KEY" },
      clientFactory: () => new FakeModelClient([[makeStepJson(1) + "\n"]]),
    });

    try {
      const badPayloads = [
        { label: "malformedJson", raw: "{not valid json" },
        { label: "emptyString", raw: JSON.stringify({ request: "   " }) },
        { label: "nonString", raw: JSON.stringify({ request: 42 }) },
        { label: "missingField", raw: JSON.stringify({ prompt: "desk" }) },
        { label: "tooLong", raw: JSON.stringify({ request: "a".repeat(501) }) },
      ];

      const statuses = {};
      let all400 = true;

      for (const item of badPayloads) {
        const r = await fetch(`${url}/api/generate`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://localhost:5173",
          },
          body: item.raw,
        });
        statuses[item.label] = r.status;
        if (r.status !== 400) {
          all400 = false;
        }
      }

      results.invalidBodiesReturn400 = { statuses, valid: all400 };
      if (!all400) results.passed = false;
    } finally {
      await closeServer(server);
    }
  }

  // 4. Second concurrent request returns 429 while first generation is active
  {
    let releaseFirstChunk;
    const firstChunkGate = new Promise((resolve) => {
      releaseFirstChunk = resolve;
    });
    let firstStreamEntered;
    const enteredPromise = new Promise((resolve) => {
      firstStreamEntered = resolve;
    });

    const tempLogDir4 = mkdtempSync(join(tmpdir(), "build-it-timing-4-"));
    const { server, url } = await startGenerateServer({
      port: 0,
      logDir: tempLogDir4,
      env: { GEMINI_API_KEY: "FAKE_CONCURRENCY_KEY" },
      clientFactory: () => ({
        async *generateStream(prompt) {
          if (prompt.includes("first build")) {
            firstStreamEntered();
            await firstChunkGate;
          }
          yield makeStepJson(1) + "\n";
        },
      }),
    });

    try {
      const firstPromise = fetch(`${url}/api/generate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:5173",
        },
        body: JSON.stringify({ request: "first build" }),
      });

      await enteredPromise;

      const secondResp = await fetch(`${url}/api/generate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:5173",
        },
        body: JSON.stringify({ request: "concurrent second build" }),
      });

      releaseFirstChunk();
      const firstResp = await firstPromise;
      const firstText = await firstResp.text();
      const firstEvents = parseSseBlockList(firstText);

      // Verify lock releases after completion so a subsequent request gets 200
      const thirdResp = await fetch(`${url}/api/generate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:5173",
        },
        body: JSON.stringify({ request: "follow-up build" }),
      });
      await thirdResp.text();

      const valid =
        secondResp.status === 429 &&
        firstResp.status === 200 &&
        thirdResp.status === 200 &&
        firstEvents.some((e) => e.event === "done" && e.data.complete === true);

      results.concurrentRequestReturns429 = {
        secondStatus: secondResp.status,
        firstStatus: firstResp.status,
        thirdStatus: thirdResp.status,
        firstEventNames: firstEvents.map((e) => e.event),
        valid,
      };
      if (!valid) results.passed = false;
    } finally {
      await closeServer(server);
      rmSync(tempLogDir4, { recursive: true, force: true });
    }
  }

  // 5. Key never appears in any response even if the fake client echoes it in a step and/or throws it
  {
    const fakeKey = "SUPER_SECRET_FAKE_GEMINI_KEY_XYZ_987";
    const tempLogDir5 = mkdtempSync(join(tmpdir(), "build-it-timing-5-"));
    const stepEchoingKey = makeStepJson(1, `Oak Shelf ${fakeKey}`) + "\n";

    const { server, url } = await startGenerateServer({
      port: 0,
      logDir: tempLogDir5,
      env: { GEMINI_API_KEY: fakeKey },
      clientFactory: () => ({
        async *generateStream() {
          yield stepEchoingKey;
          throw new Error(`Upstream exploded with key=${fakeKey}`);
        },
      }),
    });

    try {
      const resp = await fetch(`${url}/api/generate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:5173",
        },
        body: JSON.stringify({ request: "echo secret test" }),
      });

      const bodyText = await resp.text();
      const events = parseSseBlockList(bodyText);

      const stepEvt = events.find((e) => e.event === "step");
      const errEvt = events.find((e) => e.event === "error");

      const valid =
        resp.status === 200 &&
        !bodyText.includes(fakeKey) &&
        Boolean(stepEvt) &&
        stepEvt.data.title.includes("[REDACTED]") &&
        Boolean(errEvt) &&
        errEvt.data.complete === false &&
        errEvt.data.stepCount === 1 &&
        errEvt.data.message.includes("[REDACTED]");

      results.keyRedactedAcrossEventsAndErrors = {
        containsKey: bodyText.includes(fakeKey),
        eventNames: events.map((e) => e.event),
        stepTitle: stepEvt?.data?.title,
        errorPayload: errEvt?.data,
        valid,
      };
      if (!valid) results.passed = false;
    } finally {
      await closeServer(server);
      rmSync(tempLogDir5, { recursive: true, force: true });
    }
  }

  // 6. Missing GEMINI_API_KEY returns 500 cleanly without exposing secret
  {
    const { server, url } = await startGenerateServer({
      port: 0,
      env: {},
      clientFactory: () => new FakeModelClient([[makeStepJson(1) + "\n"]]),
    });

    try {
      const resp = await fetch(`${url}/api/generate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:5173",
        },
        body: JSON.stringify({ request: "missing key check" }),
      });
      const json = await resp.json();
      const valid =
        resp.status === 500 &&
        typeof json.error === "string" &&
        json.error.includes("GEMINI_API_KEY");

      results.missingKeyReturns500 = {
        status: resp.status,
        error: json.error,
        valid,
      };
      if (!valid) results.passed = false;
    } finally {
      await closeServer(server);
    }
  }

  // 7. PORT environment variable override is respected
  {
    // First find a free port briefly or pick an unlikely ephemeral port; bind 0 first?
    // Test binding via PORT env var by picking a free port discovered cleanly on 127.0.0.1:
    const probe = await startGenerateServer({ port: 0, env: { GEMINI_API_KEY: "k" } });
    const freePort = probe.port;
    await closeServer(probe.server);

    const { server, port, url } = await startGenerateServer({
      env: { GEMINI_API_KEY: "FAKE_PORT_KEY", PORT: String(freePort) },
    });
    try {
      const valid = port === freePort && url === `http://127.0.0.1:${freePort}`;
      results.portEnvOverrideRespected = { freePort, port, url, valid };
      if (!valid) results.passed = false;
    } finally {
      await closeServer(server);
    }
  }

  // 8. Step validation failure after retries writes logs/failed-steps-<timestamp>.json without key or headers
  {
    const fakeKey = "FAKE_LOG_SECRET_KEY_XYZ_123";
    const tempLogDir = mkdtempSync(join(tmpdir(), "build-it-fail-log-"));
    const badStep2Attempt0 = `{"stepNumber":2,"title":"Attempt 0 (${fakeKey})","parts":[{"id":"bad_p","step":2,"primitive":"box","dimensions":{"width":99999,"height":10,"depth":10},"position":{"x":0,"y":0,"z":0},"rotation":{"x":0,"y":0,"z":0},"color":"tan","material":"oak","qty":1}]}\n`;
    const badStep2Attempt1 = `{"stepNumber":2,"title":"Attempt 1","parts":[{"id":"bad_p","step":2,"primitive":"invalid_r1"}]}\n`;
    const badStep2Attempt2 = `{"stepNumber":2,"title":"Attempt 2","parts":[{"id":"bad_p","step":2,"primitive":"invalid_r2"}]}\n`;
    const badStep2Attempt3 = `{"stepNumber":2,"title":"Attempt 3","parts":[{"id":"bad_p","step":2,"primitive":"invalid_r3"}]}\n`;

    const { server, url } = await startGenerateServer({
      port: 0,
      logDir: tempLogDir,
      env: { GEMINI_API_KEY: fakeKey },
      clientFactory: () =>
        new FakeModelClient([
          (_prompt, opts) => {
            opts?.onMetadata?.({ finishReason: "stop", maxTokens: opts?.maxTokens });
            return [makeStepJson(1) + "\n", badStep2Attempt0];
          },
          (_prompt, opts) => {
            opts?.onMetadata?.({
              finishReason: "length",
              streamError: `trunc ${fakeKey}`,
              maxTokens: opts?.maxTokens,
            });
            return [badStep2Attempt1];
          },
          [badStep2Attempt2],
          [badStep2Attempt3],
        ]),
    });

    try {
      const resp = await fetch(`${url}/api/generate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:5173",
          "X-Custom-Auth-Header": "HEADER_SECRET_DO_NOT_LOG",
        },
        body: JSON.stringify({ request: "bookcase failure log test" }),
      });
      await resp.text();

      const files = readdirSync(tempLogDir).filter((f) =>
        /^failed-steps-.*\.json$/.test(f)
      );
      const logContent =
        files.length === 1
          ? readFileSync(join(tempLogDir, files[0]), "utf8")
          : "";
      const parsedLog = logContent ? JSON.parse(logContent) : null;
      const attempts = parsedLog?.attempts ?? [];

      const valid =
        files.length === 1 &&
        attempts.length === 4 &&
        attempts[0]?.attempt === 0 &&
        attempts[1]?.attempt === 1 &&
        attempts[2]?.attempt === 2 &&
        attempts[3]?.attempt === 3 &&
        attempts.every(
          (a) =>
            "finishReason" in a &&
            "streamError" in a &&
            Array.isArray(a.errors) &&
            a.errors.length > 0 &&
            typeof a.rawText === "string" &&
            a.rawText.length > 0
        ) &&
        attempts[0].finishReason === "stop" &&
        attempts[1].finishReason === "length" &&
        attempts[1].streamError === "trunc [REDACTED]" &&
        attempts[0].rawText.includes("Attempt 0 ([REDACTED])") &&
        attempts[1].rawText.includes("invalid_r1") &&
        attempts[3].rawText.includes("invalid_r3") &&
        !logContent.includes(fakeKey) &&
        !logContent.includes("HEADER_SECRET_DO_NOT_LOG") &&
        !logContent.includes("X-Custom-Auth-Header");

      results.failedStepsWriteSanitizedFailureLog = {
        fileCount: files.length,
        attemptNumbers: attempts.map((a) => a.attempt),
        containsKey: logContent.includes(fakeKey),
        containsHeader: logContent.includes("HEADER_SECRET_DO_NOT_LOG"),
        valid,
      };
      if (!valid) results.passed = false;
    } finally {
      await closeServer(server);
      rmSync(tempLogDir, { recursive: true, force: true });
    }
  }

  // 9. Successful SSE done event includes timing summary and writes sanitized logs/timing-<timestamp>.json
  {
    const fakeKey = "FAKE_TIMING_SECRET_KEY_999";
    const tempTimingDir = mkdtempSync(join(tmpdir(), "build-it-timing-log-"));
    const { server, url } = await startGenerateServer({
      port: 0,
      logDir: tempTimingDir,
      env: { GEMINI_API_KEY: fakeKey },
      clientFactory: () =>
        new FakeModelClient([
          (_prompt, opts) => {
            opts?.onMetadata?.({
              finishReason: "stop",
              maxTokens: opts?.maxTokens,
              inputTokens: 120,
              outputTokens: 85,
            });
            return [makeStepJson(1) + "\n", makeStepJson(2) + "\n"];
          },
        ]),
    });

    try {
      const resp = await fetch(`${url}/api/generate`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://localhost:5173",
          Authorization: `Bearer ${fakeKey}`,
          "X-Secret-Header": "HEADER_VALUE_MUST_NOT_APPEAR",
        },
        body: JSON.stringify({ request: `timing box ${fakeKey}` }),
      });

      const bodyText = await resp.text();
      const events = parseSseBlockList(bodyText);
      const doneEvt = events.find((e) => e.event === "done");
      const files = readdirSync(tempTimingDir).filter((f) =>
        /^timing-.*\.json$/.test(f)
      );
      const logContent =
        files.length === 1
          ? readFileSync(join(tempTimingDir, files[0]), "utf8")
          : "";
      const parsedLog = logContent ? JSON.parse(logContent) : null;
      const timing = doneEvt?.data?.timing;

      const valid =
        resp.status === 200 &&
        files.length === 1 &&
        Boolean(timing) &&
        typeof timing.totalTimeMs === "number" &&
        typeof timing.totalModelTimeMs === "number" &&
        typeof timing.totalCheckerTimeMs === "number" &&
        typeof timing.totalFitCheckTimeMs === "number" &&
        typeof timing.totalSolverTimeMs === "number" &&
        timing.totalInputTokens === 120 &&
        timing.totalOutputTokens === 85 &&
        Array.isArray(timing.modelRequests) &&
        timing.modelRequests.length === 1 &&
        typeof timing.modelRequests[0].timeToFirstTokenMs === "number" &&
        Array.isArray(timing.steps) &&
        timing.steps.length === 2 &&
        parsedLog?.complete === true &&
        parsedLog?.stepCount === 2 &&
        parsedLog?.timing?.totalOutputTokens === 85 &&
        !logContent.includes(fakeKey) &&
        !logContent.includes("HEADER_VALUE_MUST_NOT_APPEAR") &&
        !logContent.includes("X-Secret-Header") &&
        !logContent.includes("Authorization");

      results.timingEmittedAndLoggedWithoutSecrets = {
        fileCount: files.length,
        hasDoneTiming: Boolean(timing),
        totalInputTokens: timing?.totalInputTokens,
        totalOutputTokens: timing?.totalOutputTokens,
        containsKey: logContent.includes(fakeKey),
        containsHeader: logContent.includes("HEADER_VALUE_MUST_NOT_APPEAR"),
        valid,
      };
      if (!valid) results.passed = false;
    } finally {
      await closeServer(server);
      rmSync(tempTimingDir, { recursive: true, force: true });
    }
  }

  // 10. Valid Slice 1 LED netlist passes checker.py (-I subprocess), derives 4 steps deterministically, and omits API key from subprocess env
  {
    const fakeKey = "FAKE_NETLIST_KEY_999";
    const validNetlistJson = JSON.stringify({
      name: "blink_led",
      parts: { pi: "raspberry_pi_4", led1: "led", r1: "resistor" },
      values: { r1: 330 },
      nets: {
        SIGNAL: ["pi.GPIO17", "r1.a"],
        LED_ANODE: ["r1.b", "led1.anode"],
        GND: ["pi.GND", "led1.cathode"],
      },
    });
    const fakeClient = new FakeModelClient([[validNetlistJson]]);
    const safeEnv = buildSafeCheckerEnv({
      PATH: "/usr/bin",
      GEMINI_API_KEY: fakeKey,
      GROQ_API_KEY: fakeKey,
      BUILDMVP_API_KEY: fakeKey,
    });
    const envStrippedKey =
      !("GEMINI_API_KEY" in safeEnv) &&
      !("GROQ_API_KEY" in safeEnv) &&
      !("BUILDMVP_API_KEY" in safeEnv) &&
      safeEnv.PATH === "/usr/bin";

    const directDerived = deriveStepsFromNetlist(JSON.parse(validNetlistJson));
    const { server, url } = await startGenerateServer({
      port: 0,
      env: { GEMINI_API_KEY: fakeKey },
      clientFactory: () => fakeClient,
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

      const bodyText = await resp.text();
      const events = parseSseBlockList(bodyText);
      const stepEvents = events.filter((e) => e.event === "step");
      const doneEvent = events.find((e) => e.event === "done");

      const valid =
        resp.status === 200 &&
        envStrippedKey &&
        fakeClient.recordedPrompts.length === 1 &&
        directDerived.length === 4 &&
        stepEvents.length === 4 &&
        stepEvents[0].data.parts.some((p) => p.primitive === "box" && p.id.includes("pi")) &&
        stepEvents[1].data.description.includes("pi.GPIO17") &&
        stepEvents[1].data.description.includes("330") &&
        stepEvents[1].data.description.includes("r1.a") &&
        stepEvents[2].data.parts.some((p) => p.primitive === "cylinder" && p.id.includes("led")) &&
        stepEvents[2].data.description.includes("led1.anode") &&
        stepEvents[2].data.description.includes("led1.cathode") &&
        stepEvents[3].data.description.includes("continuity") &&
        stepEvents[3].data.description.includes("pi.GPIO17") &&
        stepEvents[3].data.description.includes("led1.cathode") &&
        doneEvent?.data?.complete === true &&
        doneEvent?.data?.stepCount === 4;

      results.validSlice1NetlistStreamsFourDerivedSteps = {
        status: resp.status,
        stepCount: stepEvents.length,
        modelCallCount: fakeClient.recordedPrompts.length,
        envStrippedKey,
        valid,
      };
      if (!valid) results.passed = false;
    } finally {
      await closeServer(server);
    }
  }

  // 11. Invalid netlist (GPIO overcurrent 47 ohm) fails checker.py, writes redacted failed-netlist log, and emits 0 steps
  {
    const tempLogDir = mkdtempSync(join(tmpdir(), "build-it-netlist-log-"));
    const fakeKey = "FAKE_NETLIST_FAIL_KEY_777";
    const badNetlistJson = JSON.stringify({
      name: "bad_led_47ohm",
      parts: { pi: "raspberry_pi_4", led1: "led", r1: "resistor" },
      values: { r1: 47 },
      nets: {
        SIGNAL: ["pi.GPIO17", "r1.a"],
        LED_ANODE: ["r1.b", "led1.anode"],
        GND: ["pi.GND", "led1.cathode"],
      },
    });
    const { server, url } = await startGenerateServer({
      port: 0,
      logDir: tempLogDir,
      env: { GEMINI_API_KEY: fakeKey },
      clientFactory: () => new FakeModelClient([[`${badNetlistJson}\n// ${fakeKey}`]]),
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

      const bodyText = await resp.text();
      const events = parseSseBlockList(bodyText);
      const stepEvents = events.filter((e) => e.event === "step");
      const errorEvent = events.find((e) => e.event === "error");

      const files = readdirSync(tempLogDir).filter((f) =>
        /^failed-netlist-.*\.json$/.test(f)
      );
      const logContent =
        files.length === 1 ? readFileSync(join(tempLogDir, files[0]), "utf8") : "";
      const parsedLog = logContent ? JSON.parse(logContent) : null;

      const valid =
        files.length === 1 &&
        stepEvents.length === 0 &&
        errorEvent?.data?.complete === false &&
        errorEvent?.data?.stepCount === 0 &&
        typeof errorEvent?.data?.message === "string" &&
        errorEvent.data.message.includes("GPIO rated limit") &&
        Array.isArray(parsedLog?.errors) &&
        parsedLog.errors.some((e) => e.includes("GPIO rated limit")) &&
        parsedLog?.netlist?.values?.r1 === 47 &&
        !logContent.includes(fakeKey);

      results.invalidSlice1NetlistWritesLogAndStreamsNoSteps = {
        fileCount: files.length,
        stepCount: stepEvents.length,
        errorMessage: errorEvent?.data?.message,
        containsKey: logContent.includes(fakeKey),
        valid,
      };
      if (!valid) results.passed = false;
    } finally {
      await closeServer(server);
      rmSync(tempLogDir, { recursive: true, force: true });
    }
  }

  process.stdout.write(JSON.stringify(results, null, 2) + "\n");
  if (!results.passed) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  process.stderr.write(String(err) + "\n");
  process.exit(1);
});
