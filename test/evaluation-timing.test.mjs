import assert from "node:assert/strict";
import { createRequire } from "node:module";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import sqlite3 from "sqlite3";
import { open } from "sqlite";

const output = path.resolve("dist/evaluation-tests/timing.cjs");
await build({
  stdin: {
    contents:
      'export * from "./src/evaluation/timing"; export * from "./src/evaluation/protocol"; export * from "./src/evaluation/report"; export * from "./src/evaluation/store";',
    resolveDir: process.cwd(),
  },
  outfile: output,
  bundle: true,
  platform: "node",
  format: "cjs",
  packages: "external",
});
const {
  BREAKDOWN_SEGMENTS,
  calculateBreakdown,
  clientTimingEvents,
  emptyBreakdown,
  parseClientMessage,
  summarize,
  EvaluationStore,
} = createRequire(import.meta.url)(output);

function serverEvents(common, frames) {
  const events = common.map((elapsedMs, index) => ({
    source: "server",
    imageIndex: 0,
    eventName: [
      "request_received",
      "navigation_start",
      "navigation_end",
      "candidates_ready",
    ][index],
    elapsedMs,
  }));
  for (const [imageIndex, marks] of frames) {
    events.push(
      ...marks.map((elapsedMs, index) => ({
        source: "server",
        imageIndex,
        eventName: [
          "capture_start",
          "capture_end",
          "compression_end",
          "send_start",
        ][index],
        elapsedMs,
      })),
    );
  }
  return events;
}

function target(
  firstImageIndex = 2,
  firstImageMs = 1000,
  firstImageKind = "lcp",
) {
  return { started: true, firstImageIndex, firstImageMs, firstImageKind };
}

function exampleEvents() {
  return [
    ...serverEvents(
      [0, 5, 605, 610],
      [
        [1, [615, 625, 630, 640]],
        [2, [650, 675, 690, 700]],
        [3, [710, 720, 730, 740]],
      ],
    ),
    ...clientTimingEvents(2, 1000, {
      receiveMs: 900,
      parseEndMs: 915,
      srcStartMs: 920,
      loadCallbackMs: 998,
    }),
  ];
}

function simpleTiming(serverMs, firstImageMs, kind = "lcp") {
  const receiveMs = firstImageMs - 100;
  const events = [
    ...serverEvents(
      [0, 0, serverMs, serverMs],
      [[1, [serverMs, serverMs, serverMs, serverMs]]],
    ),
    ...clientTimingEvents(1, firstImageMs, {
      receiveMs,
      parseEndMs: receiveMs,
      srcStartMs: receiveMs,
      loadCallbackMs: receiveMs,
    }),
  ];
  return {
    events,
    breakdown: calculateBreakdown(events, target(1, firstImageMs, kind)),
  };
}

function trialResult(evaluationId, trialId, index, firstImageMs, breakdown) {
  return {
    evaluationId,
    trialId,
    phase: index === 0 ? "initial" : "revisit",
    visitIndex: index,
    finalUrl: "https://example.com/",
    status: "success",
    firstImageMs,
    lcpImagesMs: index === 0 ? null : firstImageMs + 10,
    viewportMs: firstImageMs + 20,
    allImagesMs: firstImageMs + 20,
    navigationMs: index === 0 ? null : breakdown.serverNavigationMs,
    firstImageIndex: 1,
    imageCount: index === 0 ? 1 : 2,
    lcpImageCount: index === 0 ? 0 : 1,
    error: null,
    breakdown,
  };
}

test("the selected image determines the path, including prior work and excluding later images", () => {
  const result = calculateBreakdown(exampleEvents(), target());
  assert.equal(result.status, "complete");
  assert.deepEqual(
    BREAKDOWN_SEGMENTS.map(([key]) => result[key]),
    [200, 5, 600, 5, 40, 25, 15, 10, 15, 5, 78, 2],
  );
  assert.equal(result.serverElapsedMs, 700);
  assert.equal(result.clientElapsedMs, 100);
  assert.equal(
    BREAKDOWN_SEGMENTS.reduce((sum, [key]) => sum + result[key], 0),
    1000,
  );
  assert.equal(
    calculateBreakdown(exampleEvents(), target(2, 1000, "viewport"))
      .firstImageKind,
    "viewport",
  );
});

test("missing timing preserves measured server sections and invalid timing is never clamped", () => {
  const missing = exampleEvents().filter((event) => event.source === "server");
  const partial = calculateBreakdown(missing, target());
  assert.equal(partial.status, "partial");
  assert.equal(partial.error, "missing_client_timing");
  assert.equal(partial.serverNavigationMs, 600);
  assert.equal(partial.networkResidualMs, null);
  assert.equal(partial.clientCanvasMs, null);
  const noImage = calculateBreakdown(missing, {
    ...target(),
    firstImageIndex: null,
    firstImageMs: null,
    firstImageKind: null,
  });
  assert.equal(noImage.serverNavigationMs, 600);
  assert.equal(noImage.error, "missing_first_image");
  assert.equal(
    calculateBreakdown([], { ...target(), started: false }).status,
    "not_measured",
  );

  const negative = simpleTiming(1000, 1000).breakdown;
  assert.equal(negative.status, "invalid");
  assert.equal(negative.error, "negative_network_residual");
  assert.equal(negative.networkResidualMs, -100);
  const reversed = exampleEvents().map((event) =>
    event.source === "client" && event.eventName === "json_parse_end"
      ? { ...event, elapsedMs: 899 }
      : event,
  );
  assert.equal(
    calculateBreakdown(reversed, target()).error,
    "non_monotonic_marks",
  );
  const zeros = simpleTiming(0, 100).breakdown;
  assert.equal(zeros.status, "complete");
  assert.equal(zeros.networkResidualMs, 0);
  assert.equal(zeros.serverCaptureMs, 0);
});

test("optional client timing validation does not invalidate the existing first-image metric", () => {
  const metric = {
    action: "trial:metric",
    trialId: "a",
    firstImageIndex: 2,
    firstImageMs: 1000,
  };
  assert.equal(parseClientMessage(metric).firstImageMs, 1000);
  assert.equal(
    parseClientMessage({ ...metric, timingVersion: 2, clientTiming: {} })
      .timingError,
    "unsupported_timing_version",
  );
  const invalid = parseClientMessage({
    ...metric,
    timingVersion: 1,
    clientTiming: { receiveMs: null },
  });
  assert.equal(invalid.firstImageMs, 1000);
  assert.equal(invalid.timingError, "invalid_client_timing");
  const valid = parseClientMessage({
    ...metric,
    timingVersion: 1,
    clientTiming: {
      receiveMs: 0,
      parseEndMs: 0,
      srcStartMs: 0,
      loadCallbackMs: 0,
    },
  });
  assert.equal(valid.clientTiming.receiveMs, 0);
  assert.equal(
    calculateBreakdown(exampleEvents(), {
      ...target(),
      timingError: invalid.timingError,
    }).status,
    "invalid",
  );
});

test("means use the same complete revisit set and remain separate from existing medians", () => {
  const evaluation = {
    evaluationId: "a",
    url: "https://example.com/",
    profile: "test",
    revisitCount: 3,
  };
  const trials = [
    [10000, 100000],
    [100, 1000],
    [800, 1500],
    [900, 1100],
  ].map(([serverMs, lcpMs], index) =>
    trialResult(
      "a",
      `t${index}`,
      index,
      lcpMs,
      simpleTiming(serverMs, lcpMs).breakdown,
    ),
  );
  // A later viewport failure does not invalidate independently confirmed LCP.
  trials[2].status = "failed";
  trials[2].viewportMs = null;
  trials[2].allImagesMs = null;
  const result = summarize(evaluation, trials);
  assert.equal(result.medianMs, 1100);
  assert.equal(result.breakdown.completeCount, 3);
  assert.equal(result.breakdown.meanLcpMs, 1200);
  assert.equal(result.breakdown.means.serverNavigationMs, 600);
  assert.equal(result.breakdown.means.clientCanvasMs, 100);
  assert.equal(result.breakdown.means.networkResidualMs, 500);
  assert.equal(
    BREAKDOWN_SEGMENTS.reduce(
      (sum, [key]) => sum + result.breakdown.means[key],
      0,
    ),
    1200,
  );

  trials[3].breakdown = emptyBreakdown("partial", "missing_client_timing");
  const incomplete = summarize(evaluation, trials);
  assert.equal(incomplete.medianMs, 1100);
  assert.equal(incomplete.breakdown.completeCount, 2);
  assert.equal(incomplete.breakdown.meanLcpMs, null);
  assert.ok(
    Object.values(incomplete.breakdown.means).every((value) => value === null),
  );
  trials[3].breakdown = simpleTiming(900, 1100).breakdown;
  trials[3].lcpImagesMs = null;
  assert.equal(summarize(evaluation, trials).breakdown.completeCount, 2);
});

test("SQLite preserves raw marks, selected breakdowns, and means; CSV keeps one row per access", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "evaluation-timing-"));
  const store = await EvaluationStore.create(
    root,
    {
      urls: ["https://example.com/"],
      profiles: ["test"],
      revisitCount: 3,
      trialTimeoutMs: 60000,
    },
    {
      width: 375,
      height: 600,
      devicePixelRatio: 2,
      userAgent: "timing test",
    },
  );
  let db;
  try {
    const evaluation = await store.createEvaluation(
      "https://example.com/",
      "test",
      3,
    );
    for (const [index, [serverMs, firstImageMs]] of [
      [10000, 100000],
      [100, 1000],
      [800, 1500],
      [900, 1100],
    ].entries()) {
      const id = await store.beginTrial(
        evaluation.evaluationId,
        index === 0 ? "initial" : "revisit",
        index,
      );
      const timing = simpleTiming(
        serverMs,
        firstImageMs,
        index === 0 ? "viewport" : "lcp",
      );
      await store.finishTrial(
        trialResult(
          evaluation.evaluationId,
          id,
          index,
          firstImageMs,
          timing.breakdown,
        ),
        timing.events,
      );
    }
    await store.finish("completed", null);
    const saved = await store.getTrials(evaluation.evaluationId);
    assert.equal(saved.length, 4);
    assert.equal(saved[2].breakdown.networkResidualMs, 600);
    db = await open({
      filename: path.join(store.directory, "evaluation.sqlite"),
      driver: sqlite3.Database,
    });
    const rows = await db.all("SELECT * FROM trial_breakdowns");
    assert.equal(rows.length, 4);
    assert.ok(rows.every((row) => row.breakdown_status === "complete"));
    const marks = await db.all(
      "SELECT * FROM timing_events WHERE trial_id = ?",
      saved[2].trialId,
    );
    assert.equal(marks.length, 14);
    const recomputed = calculateBreakdown(
      marks.map((mark) => ({
        source: mark.source,
        imageIndex: mark.image_index,
        eventName: mark.event_name,
        elapsedMs: mark.elapsed_ms,
      })),
      target(1, 1500),
    );
    assert.deepEqual(recomputed, saved[2].breakdown);
    const summary = await db.get("SELECT * FROM evaluations");
    assert.equal(summary.breakdown_complete_count, 3);
    assert.equal(summary.mean_lcp_for_breakdown_ms, 1200);
    assert.equal(summary.mean_server_navigation_ms, 600);
    const csv = (
      await fs.readFile(path.join(store.directory, "measurements.csv"), "utf8")
    )
      .trim()
      .split("\r\n");
    const columns = csv[0].split(",");
    assert.equal(columns.length, 35);
    assert.equal(csv.length, 5);
    assert.ok(csv.slice(1).every((row) => row.split(",").length === 35));
    const cells = csv[3].split(",");
    assert.equal(cells[columns.indexOf("trial_id")], saved[2].trialId);
    assert.equal(cells[columns.indexOf("①＋⑨_network_residual_ms")], "600");
    assert.equal(cells[columns.indexOf("breakdown_status")], "complete");
    const aggregate = (
      await fs.readFile(path.join(store.directory, "summary.csv"), "utf8")
    )
      .trim()
      .split("\r\n");
    assert.equal(aggregate[0].split(",").length, 25);
    assert.equal(aggregate[0].split(",")[13], "①＋⑨_mean_network_residual_ms");
    assert.equal(aggregate[1].split(",")[12], "1200");

    // A failure while saving marks must roll back the entire trial update.
    const rollbackId = await store.beginTrial(
      evaluation.evaluationId,
      "revisit",
      4,
    );
    const timing = simpleTiming(100, 1000);
    await assert.rejects(
      store.finishTrial(
        trialResult(
          evaluation.evaluationId,
          rollbackId,
          4,
          1000,
          timing.breakdown,
        ),
        [{ source: "invalid", imageIndex: 1, eventName: "bad", elapsedMs: 0 }],
      ),
    );
    assert.equal(
      (await db.get("SELECT status FROM trials WHERE trial_id = ?", rollbackId))
        .status,
      "running",
    );
    assert.equal(
      (
        await db.get(
          "SELECT COUNT(*) AS count FROM trial_breakdowns WHERE trial_id = ?",
          rollbackId,
        )
      ).count,
      0,
    );
  } finally {
    await db?.close();
    await store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
