import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import puppeteer from "puppeteer";
import sqlite3 from "sqlite3";
import { open } from "sqlite";
import sharp from "sharp";
import { transform } from "esbuild";

function canvasGeometry() {
  const canvas = document.querySelector("#browser");
  const rect = canvas.getBoundingClientRect();
  return {
    innerWidth: window.innerWidth,
    innerHeight: window.innerHeight,
    devicePixelRatio: window.devicePixelRatio,
    width: canvas.width,
    height: canvas.height,
    clientWidth: canvas.clientWidth,
    left: rect.left,
    top: rect.top,
    cssWidth: rect.width,
    cssHeight: rect.height,
  };
}

test(
  "mobile evaluation preserves the normal page geometry, renders images, exports medians, and aborts when backgrounded",
  { timeout: 180000 },
  async () => {
    const root = await fs.mkdtemp(
      path.join(os.tmpdir(), "evaluation-browser-"),
    );
    // The normal page retains origin/main's layout and connection-time sizing.
    const legacyHtml = await fs.readFile("src/client/index.html", "utf8");
    const legacyClient = await transform(
      await fs.readFile("src/client/index.ts", "utf8"),
      { loader: "ts" },
    );
    const visits = new Map();
    const hero = await sharp(
      Buffer.from(
        Array.from(
          { length: 300 * 200 * 3 },
          (_, index) => (index * 73 + Math.floor(index / 41) * 17) % 256,
        ),
      ),
      { raw: { width: 300, height: 200, channels: 3 } },
    )
      .png()
      .toBuffer();
    const fixture = http.createServer((req, res) => {
      res.setHeader("Cache-Control", "no-store");
      if (req.url === "/legacy-reference") {
        res.setHeader("Content-Type", "text/html");
        res.end(
          legacyHtml.replace('src="index.js"', 'src="/legacy-client.js"'),
        );
        return;
      }
      if (req.url === "/legacy-client.js") {
        res.setHeader("Content-Type", "application/javascript");
        res.end(legacyClient.code);
        return;
      }
      if (req.url === "/hero.png") {
        setTimeout(() => {
          res.setHeader("Content-Type", "image/png");
          res.end(hero);
        }, 200);
        return;
      }
      if (req.url === "/favicon.ico") {
        res.writeHead(204).end();
        return;
      }
      const count = (visits.get(req.url) ?? 0) + 1;
      visits.set(req.url, count);
      res.setHeader("Content-Type", "text/html");
      res.end(
        req.url === "/missing"
          ? `<html><body><h1 id="${count === 1 ? "original" : "changed"}">Changed DOM</h1></body></html>`
          : '<html><body><h1 id="heading">Mobile image test</h1><img id="hero" src="/hero.png" width="300" height="200"></body></html>',
      );
    });
    await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${fixture.address().port}`;
    const server = spawn(
      process.execPath,
      ["dist/evaluation/server/index.js"],
      {
        env: {
          ...process.env,
          EVALUATION_PORT: "0",
          EVALUATION_RESULTS_DIR: root,
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let browser;
    let serverLog = "";
    server.stderr.on("data", (chunk) => {
      serverLog += chunk;
    });
    try {
      const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Server startup timed out: " + serverLog)),
          15000,
        );
        server.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Server exited (${code}): ${serverLog}`));
        });
        let buffer = "";
        server.stdout.on("data", (chunk) => {
          buffer += chunk;
          while (buffer.includes("\n")) {
            const newline = buffer.indexOf("\n");
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (!line.includes('"evaluation:listening"')) continue;
            clearTimeout(timer);
            resolve(JSON.parse(line).port);
          }
        });
      });
      const args =
        process.env["EVALUATION_NO_SANDBOX"] === "1" ? ["--no-sandbox"] : [];
      browser = await puppeteer.launch({ headless: "new", args });
      const page = await browser.newPage();
      await page.setViewport({
        width: 390,
        height: 844,
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
      });
      await page.setUserAgent(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
      );
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      const cdp = await page.createCDPSession();
      await cdp.send("Network.enable");
      const sent = [];
      const events = [];
      cdp.on("Network.webSocketFrameSent", (event) => {
        const message = JSON.parse(event.response.payloadData);
        sent.push(message);
        events.push({ direction: "sent", ...message });
      });
      cdp.on("Network.webSocketFrameReceived", (event) => {
        events.push({
          direction: "received",
          ...JSON.parse(event.response.payloadData),
        });
      });
      // Observe actual Canvas draws without depending on the client's private state.
      await page.evaluateOnNewDocument(() => {
        const frames = [];
        const images = new WeakMap();
        window.__evaluationDraws = [];
        const NativeSocket = WebSocket;
        window.WebSocket = class extends NativeSocket {
          constructor(...args) {
            super(...args);
            this.addEventListener("message", (event) => {
              const message = JSON.parse(event.data);
              if (message.action === "trial:image") frames.push(message);
            });
          }
        };
        const source = Object.getOwnPropertyDescriptor(
          HTMLImageElement.prototype,
          "src",
        );
        Object.defineProperty(HTMLImageElement.prototype, "src", {
          get: source.get,
          set(value) {
            const frame = value.startsWith("blob:") ? frames.shift() : null;
            if (frame) images.set(this, frame);
            source.set.call(this, value);
          },
        });
        const draw = CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage = function (...args) {
          const result = draw.apply(this, args);
          const frame = images.get(args[0]);
          if (frame)
            window.__evaluationDraws.push({
              trialId: frame.trialId,
              kind: frame.kind,
              imageIndex: frame.imageIndex,
            });
          return result;
        };
      });
      const reference = await browser.newPage();
      await reference.setUserAgent(
        await page.evaluate(() => navigator.userAgent),
      );
      await reference.evaluateOnNewDocument(() => {
        // Exercise the normal client's own open handler without a normal server.
        window.WebSocket = class extends EventTarget {
          constructor() {
            super();
            setTimeout(() => this.dispatchEvent(new Event("open")), 0);
          }
          send(data) {
            const message = JSON.parse(data);
            if (message.action === "init") window.__legacyDevice = message;
          }
        };
      });
      let legacyDevice;
      for (const deviceScaleFactor of [1, 3, 2]) {
        const viewport = {
          width: 390,
          height: 844,
          deviceScaleFactor,
          isMobile: true,
          hasTouch: true,
        };
        await reference.setViewport(viewport);
        await reference.goto(origin + "/legacy-reference");
        await reference.waitForFunction(() => window.__legacyDevice);
        await page.setViewport(viewport);
        await page.bringToFront();
        await page.goto(`http://127.0.0.1:${port}/`);
        await page.waitForFunction(
          () => !document.querySelector("#start").disabled,
        );
        const expected = await reference.evaluate(canvasGeometry);
        assert.deepEqual(await page.evaluate(canvasGeometry), expected);
        assert.equal(await page.$('meta[name="viewport"]'), null);
        await page.click("#show-browser");
        assert.deepEqual(await page.evaluate(canvasGeometry), expected);
        await page.click("#url-button");
        assert.deepEqual(await page.evaluate(canvasGeometry), expected);
        legacyDevice = await reference.evaluate(() => window.__legacyDevice);
      }
      // A viewport change after connecting must not recompute the stored size.
      const resized = {
        width: 390,
        height: 900,
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
      };
      await reference.setViewport(resized);
      await page.setViewport(resized);
      const expectedGeometry = await reference.evaluate(canvasGeometry);
      assert.deepEqual(await page.evaluate(canvasGeometry), expectedGeometry);
      await reference.close();
      await page.$eval(
        "#urls",
        (element, value) => {
          element.value = value;
        },
        origin + "/normal\n" + origin + "/missing",
      );
      await page.$eval("#profiles", (element) => {
        element.value = "Charles test condition";
      });
      await page.click("#start");
      await page.waitForSelector("#profile-panel:not([hidden])");
      assert.deepEqual(await page.evaluate(canvasGeometry), expectedGeometry);
      const start = sent.find((message) => message.action === "run:start");
      assert.deepEqual(start.device, {
        width: legacyDevice.width,
        height: legacyDevice.height,
        devicePixelRatio: 2,
        userAgent: legacyDevice.userAgent,
      });
      await page.evaluate(() => window.dispatchEvent(new Event("resize")));
      assert.ok(
        (
          await page.$eval("#status", (element) => element.textContent)
        ).includes("Charles"),
      );
      assert.equal(await page.$$eval("#trials tr", (rows) => rows.length), 0);
      await page.click("#confirm-profile");
      await page.waitForFunction(
        () =>
          document.querySelector("#status").textContent.includes("評価が終了"),
        { timeout: 150000 },
      );
      assert.deepEqual(errors, []);
      assert.deepEqual(
        await page.$eval("#browser", (canvas) => [canvas.width, canvas.height]),
        [1179, 2553],
      );
      assert.equal(await page.$$eval("#trials tr", (rows) => rows.length), 12);
      assert.deepEqual(
        await page.$$eval("#summaries tr", (rows) =>
          rows.map((row) => row.dataset.status),
        ),
        ["complete", "complete"],
      );
      const metrics = sent.filter(
        (message) => message.action === "trial:metric",
      );
      const complete = sent.filter(
        (message) => message.action === "trial:complete",
      );
      assert.equal(metrics.length, 12);
      assert.equal(complete.length, 12);
      for (const completed of complete) {
        const metric = metrics.find(
          (message) => message.trialId === completed.trialId,
        );
        assert.ok(completed.viewportMs >= metric.firstImageMs);
        assert.ok(sent.indexOf(metric) < sent.indexOf(completed));
        assert.equal(metric.timingVersion, 1);
        const timing = metric.clientTiming;
        assert.ok(0 <= timing.receiveMs);
        assert.ok(timing.receiveMs <= timing.parseEndMs);
        assert.ok(timing.parseEndMs <= timing.srcStartMs);
        assert.ok(timing.srcStartMs <= timing.loadCallbackMs);
        assert.ok(timing.loadCallbackMs <= metric.firstImageMs);
      }
      assert.ok(
        sent.every((message) => message.action !== "trial:lcp-complete"),
      );
      const draws = await page.evaluate(() => window.__evaluationDraws);
      for (const metric of metrics) {
        const frames = events.filter(
          (message) =>
            message.direction === "received" &&
            message.action === "trial:image" &&
            message.trialId === metric.trialId,
        );
        assert.equal(frames.length, 1);
        assert.equal(frames[0].kind, "viewport");
        assert.deepEqual(
          draws.filter((draw) => draw.trialId === metric.trialId),
          [
            {
              trialId: metric.trialId,
              kind: "viewport",
              imageIndex: metric.firstImageIndex,
            },
          ],
        );
      }
      const link = await page.$eval(
        '#downloads a[href$="summary.csv"]',
        (element) => element.href,
      );
      const runId = new URL(link).pathname.split("/")[2];
      assert.equal(
        await page.$eval(
          "#results-directory",
          (element) => element.textContent,
        ),
        `サーバPCの保存先：${path.join(root, runId)}`,
      );
      const db = await open({
        filename: path.join(root, runId, "evaluation.sqlite"),
        driver: sqlite3.Database,
        mode: sqlite3.OPEN_READONLY,
      });
      try {
        const evaluations = await db.all(
          "SELECT * FROM evaluations ORDER BY rowid",
        );
        const values = await db.all(
          "SELECT * FROM trials WHERE evaluation_id = ? AND phase = 'revisit' ORDER BY first_image_ms",
          evaluations[0].id,
        );
        assert.equal(values.length, 5);
        assert.equal(evaluations[0].median_ms, values[2].first_image_ms);
        assert.equal(evaluations[0].navigation_completed_count, 5);
        assert.equal(
          evaluations[0].navigation_median_ms,
          [...values].sort((a, b) => a.navigation_ms - b.navigation_ms)[2]
            .navigation_ms,
        );
        assert.equal(
          evaluations[0].viewport_median_ms,
          [...values].sort((a, b) => a.viewport_ms - b.viewport_ms)[2]
            .viewport_ms,
        );
        assert.ok(
          values.every(
            (value) =>
              value.lcp_image_count === 0 &&
              value.image_count === 1 &&
              value.lcp_images_ms === null &&
              value.navigation_ms > 0 &&
              value.first_image_ms === value.viewport_ms,
          ),
        );
        const segmentColumns = [
          "network_residual_ms",
          "server_request_ms",
          "server_navigation_ms",
          "server_candidate_info_ms",
          "server_until_target_capture_ms",
          "server_capture_ms",
          "server_compression_ms",
          "server_payload_ms",
          "client_json_parse_ms",
          "client_image_prepare_ms",
          "client_load_wait_ms",
          "client_canvas_ms",
        ];
        for (const value of values) {
          const breakdown = await db.get(
            "SELECT * FROM trial_breakdowns WHERE trial_id = ?",
            value.trial_id,
          );
          assert.equal(
            breakdown.breakdown_status,
            "complete",
            JSON.stringify(breakdown),
          );
          assert.equal(breakdown.first_image_kind, "viewport");
          assert.ok(breakdown.server_compression_ms > 0);
          assert.equal(breakdown.server_navigation_ms, value.navigation_ms);
          assert.ok(
            Math.abs(
              segmentColumns.reduce(
                (sum, column) => sum + breakdown[column],
                0,
              ) - value.first_image_ms,
            ) < 0.000001,
          );
          const marks = await db.all(
            "SELECT * FROM timing_events WHERE trial_id = ?",
            value.trial_id,
          );
          const get = (source, imageIndex, eventName) =>
            marks.find(
              (mark) =>
                mark.source === source &&
                mark.image_index === imageIndex &&
                mark.event_name === eventName,
            ).elapsed_ms;
          assert.equal(
            breakdown.server_elapsed_ms,
            get("server", value.first_image_index, "send_start") -
              get("server", 0, "request_received"),
          );
          assert.equal(
            breakdown.client_elapsed_ms,
            get("client", value.first_image_index, "canvas_draw_end") -
              get("client", value.first_image_index, "image_received"),
          );
          assert.equal(
            marks.filter(
              (mark) =>
                mark.source === "server" && mark.event_name === "send_start",
            ).length,
            value.image_count,
          );
          assert.ok(
            marks
              .filter(
                (mark) => mark.source === "client" && mark.image_index > 0,
              )
              .every((mark) => mark.image_index === value.first_image_index),
          );
        }
        assert.equal(evaluations[0].breakdown_complete_count, 5);
        const meanLcp =
          values.reduce((sum, value) => sum + value.first_image_ms, 0) /
          values.length;
        assert.equal(evaluations[0].mean_lcp_for_breakdown_ms, meanLcp);
        assert.ok(
          Math.abs(
            segmentColumns.reduce(
              (sum, column) => sum + evaluations[0][`mean_${column}`],
              0,
            ) - meanLcp,
          ) < 0.000001,
        );
        assert.ok(evaluations[1].median_ms > 0);
        assert.equal(evaluations[1].navigation_completed_count, 5);
        assert.ok(evaluations[1].navigation_median_ms > 0);
        const missing = await db.all(
          "SELECT * FROM trials WHERE evaluation_id = ? AND phase = 'revisit'",
          evaluations[1].id,
        );
        assert.ok(
          missing.every(
            (value) =>
              value.status === "success" &&
              value.image_count === 1 &&
              value.navigation_ms > 0,
          ),
        );
        const initial = await db.all(
          "SELECT navigation_ms FROM trials WHERE phase = 'initial'",
        );
        assert.ok(initial.every((value) => value.navigation_ms === null));
        const initialTiming = await db.all(
          "SELECT b.* FROM trial_breakdowns b JOIN trials t ON t.trial_id = b.trial_id WHERE t.phase = 'initial'",
        );
        assert.ok(
          initialTiming.every(
            (row) =>
              row.breakdown_status === "complete" &&
              row.server_navigation_ms > 0 &&
              row.first_image_kind === "viewport",
          ),
        );
        const run = await db.get("SELECT * FROM runs");
        assert.equal(JSON.parse(run.device_json).devicePixelRatio, 2);
        assert.equal(JSON.parse(run.device_json).width, legacyDevice.width);
        assert.equal(JSON.parse(run.device_json).height, legacyDevice.height);
        assert.equal(
          JSON.parse(run.metadata_json).throttling,
          "external-charles",
        );
      } finally {
        await db.close();
      }
      assert.equal((await fetch(link)).status, 200);
      await fs.mkdir("dist/evaluation-tests", { recursive: true });
      await page.screenshot({
        path: "dist/evaluation-tests/mobile.png",
        fullPage: true,
      });

      // A real tab focus change exercises the mobile page's visibility handler.
      await page.click("#start");
      await page.waitForSelector("#profile-panel:not([hidden])");
      const other = await browser.newPage();
      await other.bringToFront();
      await page.waitForFunction(() =>
        document.querySelector("#status").textContent.includes("中断しました"),
      );
      const abortedLink = await page.$eval(
        '#downloads a[href$="summary.csv"]',
        (element) => element.href,
      );
      assert.notEqual(abortedLink, link);
      assert.equal((await fetch(abortedLink)).status, 200);
      assert.deepEqual(errors, []);
    } finally {
      await browser?.close();
      if (server.exitCode === null && server.signalCode === null) {
        const exited = once(server, "exit");
        server.kill("SIGTERM");
        await exited;
      }
      await new Promise((resolve) => fixture.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
