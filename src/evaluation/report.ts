import fs from "node:fs/promises";
import path from "node:path";
import type { Summary, TrialResult } from "./protocol";
import {
  BREAKDOWN_COLUMNS,
  BREAKDOWN_SEGMENTS,
  breakdownCsvColumn,
  emptySegments,
} from "./timing";

export function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle]!;
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + upper) / 2 : upper;
}

export function summarize(
  evaluation: Pick<
    Summary,
    "evaluationId" | "url" | "profile" | "revisitCount"
  >,
  trials: TrialResult[],
  viewportOnly = false,
): Summary {
  const revisits = trials.filter(
    (trial) =>
      trial.evaluationId === evaluation.evaluationId &&
      trial.phase === "revisit",
  );
  const measuredTrials = revisits.filter(
    (trial) =>
      trial.firstImageMs !== null &&
      (viewportOnly ? trial.viewportMs !== null : trial.lcpImagesMs !== null),
  );
  const values = measuredTrials.map((trial) => trial.firstImageMs!);
  const initialSucceeded = trials.some(
    (trial) =>
      trial.evaluationId === evaluation.evaluationId &&
      trial.phase === "initial" &&
      trial.status === "success",
  );
  const viewportValues = revisits
    .filter((trial) => trial.viewportMs !== null)
    .map((trial) => trial.viewportMs!);
  const navigationValues = revisits
    .filter((trial) => trial.navigationMs !== null)
    .map((trial) => trial.navigationMs!);
  const firstImageComplete =
    initialSucceeded &&
    revisits.length === evaluation.revisitCount &&
    values.length === evaluation.revisitCount;
  const viewportComplete =
    initialSucceeded &&
    revisits.length === evaluation.revisitCount &&
    viewportValues.length === evaluation.revisitCount;
  const navigationComplete =
    initialSucceeded &&
    revisits.length === evaluation.revisitCount &&
    navigationValues.length === evaluation.revisitCount;
  const breakdownTrials = measuredTrials.filter(
    (trial) => trial.breakdown.status === "complete",
  );
  const breakdownComplete =
    firstImageComplete && breakdownTrials.length === evaluation.revisitCount;
  const means = emptySegments();
  if (breakdownComplete) {
    for (const [key] of BREAKDOWN_SEGMENTS) {
      means[key] =
        breakdownTrials.reduce(
          (total, trial) => total + trial.breakdown[key]!,
          0,
        ) / breakdownTrials.length;
    }
  }
  return {
    ...evaluation,
    successfulCount: values.length,
    medianMs: firstImageComplete ? median(values) : null,
    viewportSuccessfulCount: viewportValues.length,
    viewportMedianMs: viewportComplete ? median(viewportValues) : null,
    navigationCompletedCount: navigationValues.length,
    navigationMedianMs: navigationComplete ? median(navigationValues) : null,
    status: firstImageComplete && viewportComplete ? "complete" : "incomplete",
    breakdown: {
      completeCount: breakdownTrials.length,
      meanLcpMs: breakdownComplete
        ? breakdownTrials.reduce(
            (total, trial) => total + trial.firstImageMs!,
            0,
          ) / breakdownTrials.length
        : null,
      means,
    },
  };
}

export function csv(rows: unknown[][]): string {
  return (
    rows
      .map((row) =>
        row
          .map((value) => {
            const cell =
              value === null || value === undefined ? "" : String(value);
            return /[",\r\n]/.test(cell)
              ? `"${cell.replace(/"/g, '""')}"`
              : cell;
          })
          .join(","),
      )
      .join("\r\n") + "\r\n"
  );
}

export async function exportReports(
  directory: string,
  summaries: Summary[],
  trials: TrialResult[],
): Promise<void> {
  const byId = new Map(
    summaries.map((summary) => [summary.evaluationId, summary]),
  );
  const measurements: unknown[][] = [
    [
      "evaluation_id",
      "url",
      "charles_profile",
      "trial_id",
      "phase",
      "visit_index",
      "final_url",
      "status",
      "first_image_ms",
      "lcp_images_ms",
      "viewport_ms",
      "all_images_ms",
      "first_image_index",
      "image_count",
      "lcp_image_count",
      "error",
      "navigation_ms",
      ...BREAKDOWN_COLUMNS.map(([, column]) => breakdownCsvColumn(column)),
    ],
  ];
  for (const trial of trials) {
    const summary = byId.get(trial.evaluationId);
    measurements.push([
      trial.evaluationId,
      summary?.url,
      summary?.profile,
      trial.trialId,
      trial.phase,
      trial.visitIndex,
      trial.finalUrl,
      trial.status,
      trial.firstImageMs,
      trial.lcpImagesMs,
      trial.viewportMs,
      trial.allImagesMs,
      trial.firstImageIndex,
      trial.imageCount,
      trial.lcpImageCount,
      trial.error,
      trial.navigationMs,
      ...BREAKDOWN_COLUMNS.map(([key]) => trial.breakdown[key]),
    ]);
  }
  const aggregate: unknown[][] = [
    [
      "evaluation_id",
      "url",
      "charles_profile",
      "revisit_count",
      "successful_count",
      "median_client_lcp_image_ms",
      "viewport_successful_count",
      "median_viewport_ms",
      "status",
      "navigation_completed_count",
      "median_navigation_ms",
      "breakdown_complete_count",
      "mean_lcp_for_breakdown_ms",
      ...BREAKDOWN_SEGMENTS.map(([, column]) =>
        breakdownCsvColumn(column, true),
      ),
    ],
  ];
  for (const summary of summaries) {
    aggregate.push([
      summary.evaluationId,
      summary.url,
      summary.profile,
      summary.revisitCount,
      summary.successfulCount,
      summary.medianMs,
      summary.viewportSuccessfulCount,
      summary.viewportMedianMs,
      summary.status,
      summary.navigationCompletedCount,
      summary.navigationMedianMs,
      summary.breakdown.completeCount,
      summary.breakdown.meanLcpMs,
      ...BREAKDOWN_SEGMENTS.map(([key]) => summary.breakdown.means[key]),
    ]);
  }
  for (const [name, rows] of [
    ["measurements.csv", measurements],
    ["summary.csv", aggregate],
  ] as const) {
    const destination = path.join(directory, name);
    await fs.writeFile(`${destination}.tmp`, "\uFEFF" + csv(rows), "utf8");
    await fs.rename(`${destination}.tmp`, destination);
  }
}
