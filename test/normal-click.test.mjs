import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { build } from "esbuild";
import puppeteer from "puppeteer";
import sharp from "sharp";
import sqlite3 from "sqlite3";
import { open } from "sqlite";
import WebSocket from "ws";

test(
  "the normal viewport browser forwards scaled Canvas clicks, serializes actions, and updates after navigation",
  { timeout: 120000 },
  async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "normal-click-"));
    const serverFile = path.resolve("dist/normal-tests/server.cjs");
    const clientDirectory = path.join(root, "dist/client");
    await fs.mkdir(clientDirectory, { recursive: true });
    await build({
      entryPoints: ["src/server/index.ts"],
      outfile: serverFile,
      bundle: true,
      platform: "node",
      format: "cjs",
      packages: "external",
      plugins: [
        {
          name: "isolated-test-server",
          setup(builder) {
            builder.onLoad(
              { filter: /src\/server\/index\.ts$/ },
              async (args) => {
                let contents = await fs.readFile(args.path, "utf8");
                // Only the listening address and launch sandbox differ from production.
                contents = contents
                  .replace(
                    "const PORT: number = 3000;",
                    "const PORT: number = 0;",
                  )
                  .replace(
                    "console.log(`App listening on port ${PORT}`);",
                    "console.log(`App listening on port ${server.address().port}`);",
                  );
                if (process.env.EVALUATION_NO_SANDBOX === "1")
                  contents = contents.replace(
                    'args: ["--lang=ja"]',
                    'args: ["--lang=ja", "--no-sandbox"]',
                  );
                return { contents, loader: "ts" };
              },
            );
          },
        },
      ],
    });
    await build({
      entryPoints: ["src/client/index.ts"],
      outfile: path.join(clientDirectory, "index.js"),
      bundle: true,
      platform: "browser",
    });
    await fs.copyFile(
      "src/client/index.html",
      path.join(clientDirectory, "index.html"),
    );
    await fs.copyFile("lcp.js", path.join(root, "lcp.js"));

    let clicked = 0;
    const fixture = http.createServer((req, res) => {
      if (req.url === "/favicon.ico") {
        res.writeHead(204).end();
        return;
      }
      if (req.url === "/clicked") {
        clicked++;
        res.end("ok");
        return;
      }
      res.setHeader("Content-Type", "text/html");
      res.setHeader("Cache-Control", "no-store");
      if (req.url === "/redirect") {
        res.writeHead(302, { Location: "/interactive" }).end();
        return;
      }
      if (req.url === "/interactive") {
        res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
          <body style="margin:0;background:white">
            <p style="position:absolute;left:0;top:0;font-size:10px">A</p>
            <button style="position:absolute;left:40px;top:80px;width:160px;height:60px" onclick="document.body.style.background='rgb(0,160,0)';fetch('/clicked')">Change color</button>
            <a href="/next" style="position:absolute;left:240px;top:80px;width:160px;height:60px">Next page</a>
            <script>
              setTimeout(() => {
                document.body.insertAdjacentHTML("beforeend", '<h1 style="position:absolute;left:40px;top:0;font-size:20px">LCP click target</h1>');
              }, 100);
              setTimeout(() => { document.body.style.background = "pink"; }, 350);
            </script>
          </body>`);
        return;
      }
      if (req.url === "/large") {
        res.end(`<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1">
          <body style="margin:0"><canvas width="393" height="1600"></canvas>
          <script>
            const context = document.querySelector("canvas").getContext("2d");
            const pixels = context.createImageData(393, 1600);
            let seed = 123456789;
            for (let i = 0; i < pixels.data.length; i++) {
              seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
              pixels.data[i] = i % 4 === 3 ? 255 : seed >>> 24;
            }
            context.putImageData(pixels, 0, 0);
          </script>`);
        return;
      }
      res.end(
        req.url === "/next"
          ? '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:rgb(0,0,200)"><h1>Next page</h1></body></html>'
          : '<html><head><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;background:white"><h1 id="title" style="position:absolute;left:40px;top:0;font-size:20px">LCP click target</h1><button style="position:absolute;left:40px;top:80px;width:160px;height:60px" onclick="document.body.style.background=\'rgb(0,160,0)\';fetch(\'/clicked\')">Change color</button><a href="/next" style="position:absolute;left:240px;top:80px;width:160px;height:60px">Next page</a></body></html>',
      );
    });
    await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${fixture.address().port}`;
    const child = spawn(process.execPath, [serverFile], {
      cwd: root,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let browser;
    let db;
    let raw;
    let log = "";
    child.stderr.on("data", (chunk) => {
      log += chunk;
    });
    try {
      const port = await new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Normal server startup timed out: " + log)),
          15000,
        );
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Normal server exited (${code}): ${log}`));
        });
        let output = "";
        child.stdout.on("data", (chunk) => {
          output += chunk;
          const match = output.match(/App listening on port (\d+)/);
          if (match) {
            clearTimeout(timer);
            resolve(Number(match[1]));
          }
        });
      });

      // Send image + click back-to-back: the initial screenshot must precede the click update.
      raw = new WebSocket(`ws://127.0.0.1:${port}`);
      const frames = [];
      raw.on("message", (data) => frames.push(JSON.parse(data.toString())));
      await once(raw, "open");
      raw.send("{");
      raw.send(
        JSON.stringify({
          action: "init",
          width: 500,
          height: 400,
          userAgent: "Normal click test",
        }),
      );
      raw.send(JSON.stringify({ action: "image", url: origin + "/queue" }));
      raw.send(JSON.stringify({ action: "click", x: 100, y: 100 }));
      const deadline = Date.now() + 60000;
      while (frames.length < 2 && Date.now() < deadline) await delay(20);
      assert.equal(frames.length, 2, log);
      for (const [index, expected] of [
        [0, [255, 255, 255]],
        [1, [0, 160, 0]],
      ]) {
        const pixel = await sharp(Buffer.from(frames[index].img.data))
          .extract({ left: 10, top: 200, width: 1, height: 1 })
          .removeAlpha()
          .raw()
          .toBuffer();
        expected.forEach((value, channel) =>
          assert.ok(Math.abs(pixel[channel] - value) < 20),
        );
      }
      assert.equal(clicked, 1);

      raw.send(JSON.stringify({ action: "image", url: origin + "/large" }));
      raw.send(JSON.stringify({ action: "scroll", scrollAmount: 400 }));
      const largeDeadline = Date.now() + 10000;
      while (frames.length < 4 && Date.now() < largeDeadline) await delay(20);
      assert.equal(frames.length, 4, log);
      for (const frame of frames.slice(2)) {
        const image = Buffer.from(frame.img.data);
        assert.ok(image.length > 64000);
        const { width, height } = await sharp(image).metadata();
        assert.deepEqual({ width, height }, { width: 1179, height: 2553 });
      }
      assert.notDeepEqual(frames[2].img, frames[3].img);
      raw.close();
      raw = null;

      browser = await puppeteer.launch({
        headless: "new",
        args: process.env.EVALUATION_NO_SANDBOX === "1" ? ["--no-sandbox"] : [],
      });
      const page = await browser.newPage();
      await page.setViewport({
        width: 1000,
        height: 900,
        deviceScaleFactor: 2,
        hasTouch: true,
      });
      await page.evaluateOnNewDocument(() => {
        window.__sent = [];
        window.__frames = [];
        window.__draws = 0;
        const NativeSocket = WebSocket;
        window.WebSocket = class extends NativeSocket {
          constructor(...args) {
            super(...args);
            this.addEventListener("message", (event) =>
              window.__frames.push(JSON.parse(event.data)),
            );
          }
          send(data) {
            window.__sent.push(JSON.parse(data));
            super.send(data);
          }
        };
        const draw = CanvasRenderingContext2D.prototype.drawImage;
        CanvasRenderingContext2D.prototype.drawImage = function (...args) {
          const result = draw.apply(this, args);
          window.__draws++;
          return result;
        };
      });
      await page.goto(`http://127.0.0.1:${port}/`);
      await page.waitForFunction(() =>
        window.__sent.some((message) => message.action === "init"),
      );
      assert.equal(
        await page.$eval("#url-input", (input) => input.value),
        "https://www.yahoo.co.jp/",
      );
      const url = origin + "/redirect";
      const finalUrl = origin + "/interactive";
      await page.$eval(
        "#url-input",
        (element, value) => {
          element.value = value;
        },
        url,
      );
      await page.click("#url-button");
      await page.waitForFunction(() => window.__draws >= 1, { timeout: 60000 });
      const initial = await page.evaluate(() => {
        const frame = window.__frames.at(-1);
        const canvas = document.querySelector("#browser");
        return {
          frames: window.__frames.length,
          draws: window.__draws,
          quality: frame.quality,
          finalUrl: frame.url,
          address: document.querySelector("#url-input").value,
          label: document.querySelector("#image-quality").value,
          actual: document.querySelector("#image-size").value,
          bytes: frame.img.data.length,
          expected: `${frame.img.data.length.toLocaleString("ja-JP")} B（${canvas.width} × ${canvas.height} px）`,
        };
      });
      assert.equal(initial.frames, 1);
      assert.equal(initial.draws, 1);
      assert.equal(initial.finalUrl, finalUrl);
      assert.equal(initial.address, url);
      assert.equal(initial.label, String(initial.quality));
      assert.equal(initial.actual, initial.expected);
      db = await open({
        filename: path.join(root, "json.db"),
        driver: sqlite3.Database,
      });
      const metricDeadline = Date.now() + 5000;
      let saved;
      do {
        saved = await db.get("SELECT * FROM url WHERE url = ?", finalUrl);
        if (saved?.image_lcp >= 0) break;
        await delay(20);
      } while (Date.now() < metricDeadline);
      assert.ok(saved?.image_lcp >= 0);
      const candidates = await db.get(
        "SELECT COUNT(*) AS count FROM lcp WHERE url_id = ?",
        saved.id,
      );
      assert.ok(
        candidates.count > 0,
        "the revisit must have historical LCP candidates " + log,
      );
      const measurements = await db.all(
        "SELECT quality, score, bytes FROM webp_measurements WHERE url = ? ORDER BY quality",
        url,
      );
      assert.deepEqual(
        measurements.map(({ quality }) => quality),
        [10, 20, 30, 40, 50, 60, 70, 80, 90, 100],
      );
      assert.ok(measurements.every(({ score }) => Number.isFinite(score)));
      const selected = measurements.find(({ score }) => score >= 70);
      assert.ok(selected);
      assert.equal(initial.quality, selected.quality);
      assert.equal(initial.bytes, selected.bytes);
      assert.equal(
        (await db.get("SELECT xpath FROM lcp_profiles WHERE url = ?", url))
          .xpath,
        "/html[1]/body[1]/h1[1]",
      );
      await db.run("UPDATE url SET image_lcp = 5000 WHERE url = ?", finalUrl);
      const previous = await page.evaluate(() => ({
        frames: window.__frames.length,
        draws: window.__draws,
      }));
      await page.click("#url-button");
      await page.waitForFunction(
        (before) => window.__draws > before.draws,
        { timeout: 10000 },
        previous,
      );
      const revisitFrames = await page.evaluate(
        (before) => window.__frames.slice(before.frames),
        previous,
      );
      assert.equal(revisitFrames.length, 1);
      assert.equal(revisitFrames[0].requestUrl, url);
      assert.equal(revisitFrames[0].url, finalUrl);
      assert.equal(revisitFrames[0].x, 0);
      assert.equal(revisitFrames[0].y, 0);
      assert.equal(revisitFrames[0].quality, selected.quality);
      assert.equal(revisitFrames[0].img.data.length, selected.bytes);

      async function clickCanvas(x, y, touch = false) {
        const point = await page.$eval(
          "#browser",
          (canvas, point) => {
            const frame = window.__frames.at(-1);
            const rect = canvas.getBoundingClientRect();
            return {
              x: rect.left + (point.x * rect.width) / frame.viewportWidth,
              y: rect.top + (point.y * rect.height) / frame.viewportHeight,
            };
          },
          { x, y },
        );
        if (touch) await page.touchscreen.tap(point.x, point.y);
        else await page.mouse.click(point.x, point.y);
      }
      const beforeClick = await page.evaluate(() => window.__draws);
      await clickCanvas(100, 100, true);
      await page.waitForFunction(
        // The legacy touch handler also sends a zero-distance scroll update.
        (before) => window.__draws >= before + 2,
        {},
        beforeClick,
      );
      const click = await page.evaluate(() =>
        window.__sent.filter((message) => message.action === "click").at(-1),
      );
      assert.ok(Math.abs(click.x - 100) < 1 && Math.abs(click.y - 100) < 1);
      assert.equal(clicked, 2);
      assert.equal(await page.$eval("#url-input", (input) => input.value), url);
      const green = await page.$eval("#browser", (canvas) => [
        ...canvas.getContext("2d").getImageData(10, 200, 1, 1).data,
      ]);
      assert.ok(green[1] > 130 && green[0] < 20 && green[2] < 20);
      const beforeNavigation = await page.evaluate(() => window.__draws);
      await clickCanvas(280, 100);
      await page.waitForFunction(
        (before) =>
          window.__draws > before &&
          document.querySelector("#url-input").value.endsWith("/next"),
        {},
        beforeNavigation,
      );
      const blue = await page.$eval("#browser", (canvas) => [
        ...canvas.getContext("2d").getImageData(10, 200, 1, 1).data,
      ]);
      assert.ok(blue[2] > 170 && blue[0] < 20 && blue[1] < 20);
    } finally {
      raw?.terminate();
      await db?.close();
      await browser?.close();
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill("SIGINT");
        await exited;
      }
      await new Promise((resolve) => fixture.close(resolve));
      await fs.rm(root, { recursive: true, force: true });
    }
  },
);
