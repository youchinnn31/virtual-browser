import fs from "node:fs/promises";
import path from "node:path";
import { performance } from "node:perf_hooks";
import express from "express";
import puppeteer, {
  KnownDevices,
  type BrowserContext,
  type Page,
} from "puppeteer";
import {
  installLcpNotifications,
  navigateForCapture,
} from "../server/navigate-for-capture";
import type { LcpCandidate } from "../server/page-lcp";
import {
  encodeWebp,
  measureWebp,
  MIN_WEBP_SCORE,
  type WebpMeasurement,
} from "../server/webp-quality";
import WebSocket, { WebSocketServer } from "ws";
import {
  parseClientMessage,
  type ClientMessage,
  type DeviceInfo,
  type EvaluationConfig,
  type ImageKind,
  type Phase,
  type ServerMessage,
  type TrialResult,
} from "./protocol";
import { EvaluationStore, type EvaluationRecord } from "./store";
import {
  calculateBreakdown,
  clientTimingEvents,
  emptyBreakdown,
  type TimingEvent,
} from "./timing";

const captureDeviceName = "Pixel 5";
const captureDevice = KnownDevices[captureDeviceName];
const ROOT = path.resolve(__dirname, "..");
const RESULTS = path.resolve(
  process.env["EVALUATION_RESULTS_DIR"] ??
    path.join(ROOT, "..", "..", "evaluation", "results"),
);

interface Waiter {
  matches: (message: ClientMessage) => boolean;
  resolve: (message: ClientMessage) => void;
  reject: (error: Error) => void;
}

interface ActiveTrial {
  id: string;
  abort: AbortController;
  sentCount: number;
  viewportMs: number | null;
  navigationMs: number | null;
  imagesEnded: boolean;
  started: boolean;
  metric: Extract<ClientMessage, { action: "trial:metric" }> | null;
  timingOrigin: number | null;
  timingEvents: TimingEvent[];
  imageKinds: Map<number, ImageKind>;
}

interface Session {
  ws: WebSocket;
  config: EvaluationConfig;
  device: DeviceInfo;
  abort: AbortController;
  waiters: Set<Waiter>;
  store: EvaluationStore | null;
  trial: ActiveTrial | null;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function signalError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new Error("evaluation_aborted");
}

function check(signal: AbortSignal): void {
  if (signal.aborted) throw signalError(signal);
}

function send(ws: WebSocket, message: ServerMessage): void {
  if (ws.readyState !== WebSocket.OPEN) throw new Error("client_disconnected");
  ws.send(JSON.stringify(message));
}

function notify(ws: WebSocket, message: ServerMessage): void {
  if (ws.readyState === WebSocket.OPEN) send(ws, message);
}

function waitFor(
  session: Session,
  matches: Waiter["matches"],
  signal: AbortSignal,
): Promise<ClientMessage> {
  let waiter: Waiter;
  let onAbort: () => void;
  const promise = new Promise<ClientMessage>((resolve, reject) => {
    const cleanup = (): void => {
      session.waiters.delete(waiter);
      signal.removeEventListener("abort", onAbort);
    };
    waiter = {
      matches,
      resolve: (message) => {
        cleanup();
        resolve(message);
      },
      reject: (error) => {
        cleanup();
        reject(error);
      },
    };
    onAbort = () => waiter.reject(signalError(signal));
    session.waiters.add(waiter);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  // Rendering may fail before its acknowledgement is awaited.
  void promise.catch(() => undefined);
  return promise;
}

function markServer(
  trial: ActiveTrial,
  eventName: string,
  imageIndex = 0,
  at = performance.now(),
): void {
  if (trial.timingOrigin === null) return;
  trial.timingEvents.push({
    source: "server",
    imageIndex,
    eventName,
    elapsedMs: at - trial.timingOrigin,
  });
}

function receive(
  session: Session,
  message: ClientMessage,
  receivedAt: number,
): void {
  if (message.action === "run:abort") {
    session.abort.abort(new Error(message.reason));
    return;
  }
  if ("trialId" in message) {
    const trial = session.trial;
    if (!trial || message.trialId !== trial.id) return;
    if (message.action === "trial:start" && trial.timingOrigin === null) {
      trial.timingOrigin = receivedAt;
      markServer(trial, "request_received", 0, receivedAt);
    }
    if (message.action === "trial:error") {
      trial.abort.abort(new Error(message.error));
      return;
    }
    if (message.action === "trial:metric") {
      if (
        !trial.started ||
        trial.metric ||
        message.firstImageIndex > trial.sentCount
      ) {
        trial.abort.abort(new Error("invalid_first_image_result"));
      } else {
        trial.metric = message;
      }
      return;
    }
    if (message.action === "trial:complete") {
      if (
        !trial.metric ||
        !trial.imagesEnded ||
        message.renderedCount !== trial.sentCount ||
        message.viewportMs < trial.metric.firstImageMs
      ) {
        trial.abort.abort(new Error("invalid_render_completion"));
        return;
      }
      trial.viewportMs = message.viewportMs;
    }
  }
  for (const waiter of [...session.waiters]) {
    if (waiter.matches(message)) waiter.resolve(message);
  }
}

async function renderViewport(
  session: Session,
  page: Page,
  trial: ActiveTrial,
  url: string,
  quality: number | null,
  referencePng?: Buffer,
): Promise<{ quality: number | null; measurements: WebpMeasurement[] }> {
  check(trial.abort.signal);
  await page.evaluate(() => window.scrollTo(0, 0));
  const imageIndex = trial.sentCount + 1;
  markServer(trial, "capture_start", imageIndex);
  const png = referencePng ?? (await page.screenshot({ type: "png" }));
  markServer(trial, "capture_end", imageIndex);
  let measurements: WebpMeasurement[] = [];
  if (referencePng) {
    try {
      measurements = await measureWebp(referencePng, trial.abort.signal);
      quality =
        measurements.find(({ score }) => score >= MIN_WEBP_SCORE)?.quality ??
        null;
    } catch (error) {
      check(trial.abort.signal);
      console.error("WebP measurement failed", error);
    }
  }
  check(trial.abort.signal);
  const screenshot = await encodeWebp(png, quality);
  markServer(trial, "compression_end", imageIndex);
  check(trial.abort.signal);
  trial.sentCount++;
  trial.imageKinds.set(imageIndex, "viewport");
  const serialized = JSON.stringify({
    action: "trial:image",
    trialId: trial.id,
    imageIndex,
    kind: "viewport",
    url,
    img: screenshot.toJSON(),
    quality,
    x: 0,
    y: 0,
    xpath: null,
  } satisfies ServerMessage);
  if (session.ws.readyState !== WebSocket.OPEN)
    throw new Error("client_disconnected");
  markServer(trial, "send_start", imageIndex);
  session.ws.send(serialized);
  trial.imagesEnded = true;
  send(session.ws, {
    action: "trial:images-end",
    trialId: trial.id,
    kind: "viewport",
    imageCount: trial.sentCount,
  });
  return { quality, measurements };
}

async function runTrial(
  session: Session,
  page: Page,
  evaluation: EvaluationRecord,
  phase: Phase,
  visitIndex: number,
  savedXPath?: string | null,
  webpQuality: number | null = null,
): Promise<{ result: TrialResult; webpQuality: number | null }> {
  const store = session.store!;
  const trialId = await store.beginTrial(
    evaluation.evaluationId,
    phase,
    visitIndex,
  );
  const trial: ActiveTrial = {
    id: trialId,
    abort: new AbortController(),
    sentCount: 0,
    viewportMs: null,
    navigationMs: null,
    imagesEnded: false,
    started: false,
    metric: null,
    timingOrigin: null,
    timingEvents: [],
    imageKinds: new Map(),
  };
  session.trial = trial;
  const onAbort = (): void =>
    trial.abort.abort(signalError(session.abort.signal));
  session.abort.signal.addEventListener("abort", onAbort, { once: true });
  if (session.abort.signal.aborted) onAbort();
  const closePage = (): void => {
    void page.close().catch(() => undefined);
  };
  trial.abort.signal.addEventListener("abort", closePage, { once: true });
  const timer = setTimeout(
    () => trial.abort.abort(new Error("trial_timeout")),
    session.config.trialTimeoutMs,
  );
  let initialCandidate: LcpCandidate | null | undefined;
  let measurements: WebpMeasurement[] = [];
  const result: TrialResult = {
    trialId,
    evaluationId: evaluation.evaluationId,
    phase,
    visitIndex,
    finalUrl: "",
    status: "failed",
    firstImageMs: null,
    lcpImagesMs: null,
    viewportMs: null,
    allImagesMs: null,
    navigationMs: null,
    firstImageIndex: null,
    imageCount: 0,
    lcpImageCount: 0,
    error: null,
    breakdown: emptyBreakdown(),
  };
  try {
    const start = waitFor(
      session,
      (message) =>
        message.action === "trial:start" && message.trialId === trialId,
      trial.abort.signal,
    );
    send(session.ws, {
      action: "trial:ready",
      trialId,
      evaluationId: evaluation.evaluationId,
      url: evaluation.url,
      profile: evaluation.profile,
      phase,
      visitIndex,
      timeoutMs: session.config.trialTimeoutMs,
    });
    await start;
    trial.started = true;
    const complete = waitFor(
      session,
      (message) =>
        message.action === "trial:complete" && message.trialId === trialId,
      trial.abort.signal,
    );
    const navigation = await navigateForCapture(
      page,
      evaluation.url,
      savedXPath,
      phase === "initial",
    );
    const { startedAt, readyAt, reason, candidate } = navigation;
    markServer(trial, "navigation_start", 0, startedAt);
    markServer(trial, "navigation_end", 0, readyAt);
    markServer(trial, `capture_trigger_${reason}`, 0, readyAt);
    if (phase === "revisit") trial.navigationMs = readyAt - startedAt;
    else initialCandidate = candidate;
    check(trial.abort.signal);
    result.finalUrl = page.url();
    markServer(trial, "candidates_ready");
    const rendered = await renderViewport(
      session,
      page,
      trial,
      result.finalUrl,
      webpQuality,
      navigation.referencePng,
    );
    webpQuality = rendered.quality;
    measurements = rendered.measurements;
    const acknowledgement = await complete;
    check(trial.abort.signal);
    if (acknowledgement.action !== "trial:complete" || !trial.metric)
      throw new Error("missing_render_result");
    result.status = "success";
    result.allImagesMs = acknowledgement.viewportMs;
  } catch (error) {
    result.error = trial.abort.signal.aborted
      ? errorText(signalError(trial.abort.signal))
      : errorText(error);
    if (!trial.abort.signal.aborted) trial.abort.abort(error);
  } finally {
    clearTimeout(timer);
    session.abort.signal.removeEventListener("abort", onAbort);
    trial.abort.signal.removeEventListener("abort", closePage);
    if (trial.metric) {
      result.firstImageMs = trial.metric.firstImageMs;
      result.firstImageIndex = trial.metric.firstImageIndex;
    }
    result.imageCount = trial.sentCount;
    result.viewportMs = trial.viewportMs;
    result.allImagesMs = trial.viewportMs;
    result.navigationMs = trial.navigationMs;
    if (trial.metric) {
      trial.timingEvents.push(
        ...clientTimingEvents(
          trial.metric.firstImageIndex,
          trial.metric.firstImageMs,
          trial.metric.clientTiming,
        ),
      );
    }
    result.breakdown = calculateBreakdown(trial.timingEvents, {
      started: trial.started,
      firstImageIndex: result.firstImageIndex,
      firstImageMs: result.firstImageMs,
      firstImageKind:
        result.firstImageIndex === null
          ? null
          : (trial.imageKinds.get(result.firstImageIndex) ?? null),
      ...(trial.metric?.timingError
        ? { timingError: trial.metric.timingError }
        : {}),
    });
    if (result.finalUrl === "" && !page.isClosed())
      result.finalUrl = page.url();
    session.trial = null;
    // Release any pending acknowledgement on failure.
    if (!trial.abort.signal.aborted)
      trial.abort.abort(new Error("trial_finished"));
  }
  await store.finishTrial(
    result,
    trial.timingEvents,
    initialCandidate,
    measurements,
  );
  notify(session.ws, { action: "trial:saved", result });
  return { result, webpQuality };
}

async function skipTrials(
  session: Session,
  evaluation: EvaluationRecord,
  startIndex: number,
  reason: string,
): Promise<void> {
  for (let index = startIndex; index <= evaluation.revisitCount; index++) {
    const trialId = await session.store!.beginTrial(
      evaluation.evaluationId,
      "revisit",
      index,
    );
    const result: TrialResult = {
      trialId,
      evaluationId: evaluation.evaluationId,
      phase: "revisit",
      visitIndex: index,
      finalUrl: "",
      status: "skipped",
      firstImageMs: null,
      lcpImagesMs: null,
      viewportMs: null,
      allImagesMs: null,
      navigationMs: null,
      firstImageIndex: null,
      imageCount: 0,
      lcpImageCount: 0,
      error: reason,
      breakdown: emptyBreakdown("not_measured", "trial_skipped"),
    };
    await session.store!.finishTrial(result);
    notify(session.ws, { action: "trial:saved", result });
  }
}

async function runEvaluation(
  session: Session,
  context: BrowserContext,
  evaluation: EvaluationRecord,
): Promise<void> {
  const page = await context.newPage();
  await page.setBypassCSP(true);
  await page.setExtraHTTPHeaders({ "Accept-Language": "ja-JP" });
  await page.emulate(captureDevice);
  try {
    await installLcpNotifications(page);
    const initial = await runTrial(session, page, evaluation, "initial", 0);
    if (initial.result.status !== "success") {
      await skipTrials(session, evaluation, 1, "initial_access_failed");
      return;
    }
    const [target] = await session.store!.getCandidates(
      evaluation.evaluationId,
    );
    for (let index = 1; index <= evaluation.revisitCount; index++) {
      check(session.abort.signal);
      const { result } = await runTrial(
        session,
        page,
        evaluation,
        "revisit",
        index,
        target?.xpath,
        initial.webpQuality,
      );
      if (result.status !== "success" && page.isClosed()) {
        // Replacing the browser would change the within-evaluation cache state.
        await skipTrials(
          session,
          evaluation,
          index + 1,
          "evaluation_browser_closed",
        );
        break;
      }
    }
  } finally {
    await page.close().catch(() => undefined);
  }
}

async function main(): Promise<void> {
  const port = Number(process.env["EVALUATION_PORT"] ?? 3001);
  if (!Number.isInteger(port) || port < 0 || port > 65535)
    throw new Error("Invalid EVALUATION_PORT");
  const args = ["--lang=ja"];
  if (process.env["EVALUATION_NO_SANDBOX"] === "1") args.push("--no-sandbox");
  const browser = await puppeteer.launch({
    headless: "new",
    ignoreHTTPSErrors: true,
    args,
  });
  const buildInfo: unknown = JSON.parse(
    await fs.readFile(path.join(ROOT, "build-info.json"), "utf8"),
  );
  const app = express();
  app.use(express.static(path.join(ROOT, "client")));
  app.get("/health", (_req, res) => {
    res.json({ status: "ready" });
  });
  let session: Session | null = null;
  let running: Promise<void> | null = null;

  app.get("/results/:runId/:file", (req, res) => {
    const { runId, file } = req.params;
    if (
      !/^[a-f0-9-]{36}$/.test(runId) ||
      !["evaluation.sqlite", "measurements.csv", "summary.csv"].includes(file)
    ) {
      res.sendStatus(404);
      return;
    }
    if (session?.store?.runId === runId) {
      res.status(409).send("評価終了後にダウンロードできます。");
      return;
    }
    res.download(path.join(RESULTS, runId, file), file, (error) => {
      if (error && !res.headersSent) res.sendStatus(404);
    });
  });

  const server = app.listen(port, "0.0.0.0");
  const wss = new WebSocketServer({
    server,
    perMessageDeflate: {
      zlibDeflateOptions: { chunkSize: 1024, memLevel: 7, level: 3 },
      zlibInflateOptions: { chunkSize: 10 * 1024 },
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
      serverMaxWindowBits: 10,
      concurrencyLimit: 10,
      threshold: 1024,
    },
  });

  const run = async (current: Session): Promise<void> => {
    let status: "completed" | "aborted" | "failed" = "completed";
    let failure: string | null = null;
    try {
      const store = await EvaluationStore.create(
        RESULTS,
        current.config,
        current.device,
        {
          build: buildInfo,
          browserVersion: await browser.version(),
          nodeVersion: process.version,
          serverDeviceScaleFactor: captureDevice.viewport.deviceScaleFactor,
          serverViewport: captureDevice.viewport,
          serverDevice: captureDeviceName,
          imageSizeBudgetBytes: null,
          throttling: "external-charles",
          navigationWaitUntil: "networkidle2",
          revisitCaptureTrigger: "lcp-match-or-networkidle2",
          renderingPolicy: "viewport-only",
          webpMinScore: MIN_WEBP_SCORE,
          protocolVersion: 2,
        },
      );
      current.store = store;
      check(current.abort.signal);
      send(current.ws, {
        action: "run:created",
        runId: store.runId,
        resultsDirectory: store.directory,
        evaluationCount:
          current.config.urls.length * current.config.profiles.length,
      });
      for (const [profileIndex, profile] of current.config.profiles.entries()) {
        const confirmed = waitFor(
          current,
          (message) =>
            message.action === "profile:confirmed" &&
            message.runId === store.runId &&
            message.profileIndex === profileIndex,
          current.abort.signal,
        );
        send(current.ws, {
          action: "profile:required",
          runId: store.runId,
          profileIndex,
          profile,
        });
        await confirmed;
        for (const url of current.config.urls) {
          check(current.abort.signal);
          const evaluation = await store.createEvaluation(
            url,
            profile,
            current.config.revisitCount,
          );
          const context = await browser.createIncognitoBrowserContext();
          try {
            await runEvaluation(current, context, evaluation);
          } finally {
            await context.close().catch(() => undefined);
            const summary = await store.summarize(evaluation);
            await store.exportReports();
            notify(current.ws, { action: "evaluation:complete", summary });
          }
        }
      }
      check(current.abort.signal);
    } catch (error) {
      status = current.abort.signal.aborted ? "aborted" : "failed";
      failure = errorText(error);
    } finally {
      if (current.store) {
        try {
          await current.store.finish(status, failure);
          console.log(
            JSON.stringify({
              event: "evaluation:results-saved",
              runId: current.store.runId,
              resultsDirectory: current.store.directory,
            }),
          );
        } catch (error) {
          status = "failed";
          failure = errorText(error);
          console.error(
            JSON.stringify({
              event: "evaluation:save-failed",
              runId: current.store.runId,
              resultsDirectory: current.store.directory,
              error: failure,
            }),
          );
        }
        try {
          await current.store.close();
        } catch (error) {
          status = "failed";
          failure = errorText(error);
        }
      }
      // Clear the active run before advertising downloadable results.
      if (session === current) session = null;
      if (current.store)
        notify(current.ws, {
          action: "run:finished",
          runId: current.store.runId,
          status,
          error: failure,
        });
      else
        notify(current.ws, {
          action: "error",
          error: failure ?? "run_creation_failed",
        });
    }
  };

  wss.on("connection", (ws, request) => {
    if (request.url !== "/ws") {
      ws.close(1008, "Use /ws");
      return;
    }
    notify(ws, { action: "connection:ready" });
    ws.on("error", () => {
      if (session?.ws === ws)
        session.abort.abort(new Error("client_connection_error"));
    });
    ws.on("close", () => {
      if (session?.ws === ws)
        session.abort.abort(new Error("client_disconnected"));
    });
    ws.on("message", (data) => {
      const receivedAt = performance.now();
      try {
        const message = parseClientMessage(JSON.parse(data.toString()));
        if (message.action === "run:start") {
          if (session) {
            send(ws, { action: "error", error: "別の評価が実行中です。" });
            return;
          }
          const current: Session = {
            ws,
            config: message.config,
            device: message.device,
            abort: new AbortController(),
            waiters: new Set(),
            store: null,
            trial: null,
          };
          session = current;
          running = run(current).catch((error: unknown) => {
            console.error(error);
            if (session === current) session = null;
            notify(ws, { action: "error", error: errorText(error) });
          });
        } else if (session?.ws === ws) {
          receive(session, message, receivedAt);
        }
      } catch (error) {
        notify(ws, { action: "error", error: errorText(error) });
      }
    });
  });
  server.on("listening", () => {
    const address = server.address();
    console.log(
      JSON.stringify({
        event: "evaluation:listening",
        port: typeof address === "object" && address ? address.port : port,
        resultsDirectory: RESULTS,
      }),
    );
  });
  server.on("error", (error) => {
    console.error(error);
    void browser.close().finally(() => {
      process.exitCode = 1;
    });
  });
  let closing = false;
  const shutdown = async (): Promise<void> => {
    if (closing) return;
    closing = true;
    session?.abort.abort(new Error("server_shutdown"));
    await running;
    for (const client of wss.clients) client.terminate();
    await new Promise<void>((resolve) => wss.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await browser.close();
  };
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void shutdown().catch((error: unknown) => {
        console.error(error);
        process.exitCode = 1;
      });
    });
  }
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
