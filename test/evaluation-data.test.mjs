import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { test } from "node:test";
import { build } from "esbuild";

const output = path.resolve("dist/evaluation-tests/data.cjs");
await build({
  stdin: {
    contents:
      'export * from "./src/evaluation/protocol"; export * from "./src/evaluation/report"; export * from "./src/evaluation/store"; export * from "./src/evaluation/timing";',
    resolveDir: process.cwd(),
  },
  outfile: output,
  bundle: true,
  platform: "node",
  format: "cjs",
  packages: "external",
});
const {
  EvaluationStore,
  median,
  parseConfig,
  parseClientMessage,
  emptyBreakdown,
} = createRequire(import.meta.url)(output);

test("configuration validates URLs, counts, deadlines, and numeric results", () => {
  const config = {
    urls: ["https://example.com/"],
    profiles: ["128kbps"],
    revisitCount: 5,
    trialTimeoutMs: 60000,
  };
  assert.deepEqual(parseConfig(config), config);
  for (const change of [
    { revisitCount: 0 },
    { urls: ["file:///tmp/a"] },
    { trialTimeoutMs: 0 },
    { profiles: [] },
  ]) {
    assert.throws(() => parseConfig({ ...config, ...change }));
  }
  assert.throws(() =>
    parseClientMessage({
      action: "trial:metric",
      trialId: "a",
      firstImageMs: NaN,
      firstImageIndex: 1,
    }),
  );
  assert.equal(median([5, 1, 3]), 3);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test("one run keeps candidates isolated and exports only the n revisit values into each median", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "evaluation-data-"));
  const config = {
    urls: ["https://example.com/"],
    profiles: ["128kbps", 'slow,"network"', "viewport failure"],
    revisitCount: 5,
    trialTimeoutMs: 60000,
  };
  const store = await EvaluationStore.create(root, config, {
    width: 375,
    height: 500,
    devicePixelRatio: 2,
    userAgent: "test",
  });
  try {
    const first = await store.createEvaluation(
      config.urls[0],
      config.profiles[0],
      5,
    );
    const second = await store.createEvaluation(
      config.urls[0],
      config.profiles[1],
      5,
    );
    const third = await store.createEvaluation(
      config.urls[0],
      config.profiles[2],
      5,
    );
    await store.saveCandidates(first.evaluationId, [
      { url: config.urls[0], lcp: 100, xpath: "/early" },
      { url: config.urls[0], lcp: 200, xpath: "/late" },
    ]);
    assert.deepEqual(
      (await store.getCandidates(first.evaluationId)).map((c) => c.xpath),
      ["/late", "/early"],
    );
    assert.deepEqual(await store.getCandidates(second.evaluationId), []);
    for (const evaluation of [first, second, third]) {
      for (let index = 0; index <= 5; index++) {
        const phase = index === 0 ? "initial" : "revisit";
        const trialId = await store.beginTrial(
          evaluation.evaluationId,
          phase,
          index,
        );
        const lcpFailed = evaluation === second && index === 3;
        const failed = lcpFailed || (evaluation === third && index === 5);
        await store.finishTrial({
          trialId,
          evaluationId: evaluation.evaluationId,
          phase,
          visitIndex: index,
          finalUrl: config.urls[0],
          status: failed ? "failed" : "success",
          firstImageMs: index === 0 ? 99999 : index * 100,
          lcpImagesMs: index === 0 || lcpFailed ? null : index * 100 + 5,
          viewportMs: failed ? null : 100000,
          allImagesMs: failed ? null : 100000,
          navigationMs: index === 0 || lcpFailed ? null : index * 10,
          firstImageIndex: 1,
          imageCount: index === 0 ? 1 : 3,
          lcpImageCount: index === 0 ? 0 : 2,
          error: failed ? "trial_timeout" : null,
          breakdown: emptyBreakdown("partial", "missing_client_timing"),
        });
      }
    }
    const complete = await store.summarize(first);
    assert.equal(complete.medianMs, 300);
    assert.equal(complete.successfulCount, 5);
    assert.equal(complete.viewportMedianMs, 100000);
    assert.equal(complete.navigationCompletedCount, 5);
    assert.equal(complete.navigationMedianMs, 30);
    const incomplete = await store.summarize(second);
    assert.equal(incomplete.medianMs, null);
    assert.equal(incomplete.successfulCount, 4);
    assert.equal(incomplete.status, "incomplete");
    assert.equal(incomplete.navigationCompletedCount, 4);
    assert.equal(incomplete.navigationMedianMs, null);
    const viewportFailure = await store.summarize(third);
    assert.equal(viewportFailure.medianMs, 300);
    assert.equal(viewportFailure.successfulCount, 5);
    assert.equal(viewportFailure.viewportSuccessfulCount, 4);
    assert.equal(viewportFailure.viewportMedianMs, null);
    assert.equal(viewportFailure.navigationCompletedCount, 5);
    assert.equal(viewportFailure.navigationMedianMs, 30);
    const stored = await store.getTrials(first.evaluationId);
    assert.deepEqual(
      stored.map((trial) => trial.navigationMs),
      [null, 10, 20, 30, 40, 50],
    );
    const failed = (await store.getTrials(third.evaluationId)).at(-1);
    assert.equal(failed.status, "failed");
    assert.equal(failed.navigationMs, 50);
    await store.finish("completed", null);
    const raw = await fs.readFile(
      path.join(store.directory, "measurements.csv"),
      "utf8",
    );
    const summary = await fs.readFile(
      path.join(store.directory, "summary.csv"),
      "utf8",
    );
    assert.equal(raw.trim().split("\r\n").length, 19);
    assert.match(raw, /trial_timeout/);
    assert.match(summary, /5,5,300,5,100000,complete/);
    assert.match(summary, /5,4,,4,,incomplete/);
    assert.match(summary, /5,5,300,4,,incomplete/);
    assert.match(summary, /"slow,""network"""/);
    const columns = raw.split("\r\n")[0].split(",");
    assert.equal(columns.length, 35);
    assert.equal(columns[16], "navigation_ms");
    assert.equal(columns[34], "breakdown_error");
    assert.equal(raw.split("\r\n")[1].split(",")[16], "");
    assert.equal(raw.split("\r\n")[6].split(",")[16], "50");
    const summaryColumns = summary.split("\r\n")[0].split(",");
    assert.equal(summaryColumns.length, 25);
    assert.equal(summaryColumns[10], "median_navigation_ms");
    assert.equal(summaryColumns[11], "breakdown_complete_count");
    assert.ok(summary.split("\r\n")[1].includes(",complete,5,30,0,"));
    assert.ok(summary.split("\r\n")[2].includes(",incomplete,4,,0,"));
    assert.ok(summary.split("\r\n")[3].includes(",incomplete,5,30,0,"));
    assert.equal((await fs.readdir(root)).length, 1);
  } finally {
    await store.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});
