"use strict";

import path from "path";

import express, { Express } from "express";
import puppeteer, { KnownDevices } from "puppeteer";

import sqlite3 from "sqlite3";
import WebSocket, { WebSocketServer } from "ws";

import { UrlEntity } from "./types/urlEntity";
import { WSRequest } from "./types/wsRequest";
import { WSResponse } from "./types/wsResponse";
import { UrlRepository } from "./repository/url.repository";
import { LcpRepository } from "./repository/lcp.repository";
import {
  installLcpNotifications,
  navigateForCapture,
} from "./navigate-for-capture";

const PORT: number = 3000; // 仮想ブラウザのPORT番号

const db = new sqlite3.Database("./json.db");

/**
 * 仮想ブラウザの処理
 */
async function main(): Promise<void> {
  const app: Express = express();

  app.use(express.static(path.resolve("dist/client")));
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));

  // テーブルの作成
  db.serialize(() => {
    db.run(
      "CREATE TABLE IF NOT EXISTS url(id INTEGER PRIMARY KEY, url TEXT UNIQUE, image_lcp INTEGER NOT NULL, access_num INTEGER NOT NULL)",
    );
    db.run(
      "CREATE TABLE IF NOT EXISTS lcp(id INTEGER PRIMARY KEY AUTOINCREMENT, lcp INTEGER NOT NULL, xpath TEXT, url_id INTEGER, FOREIGN KEY (url_id) REFERENCES url(id))",
    );
  });

  // DB操作用のレポジトリ
  const urlRepository: UrlRepository = new UrlRepository(db);
  const lcpRepository: LcpRepository = new LcpRepository(db);
  await lcpRepository.initialize();

  // headlessブラウザの起動
  const browser = await puppeteer.launch({
    headless: "new",
    ignoreHTTPSErrors: true,
    args: ["--lang=ja"],
  });

  // pageインスタンスの生成
  const page = await browser.newPage();
  const device = KnownDevices["Pixel 5"];
  await page.emulate(device);
  await page.setBypassCSP(true);
  await page.setExtraHTTPHeaders({
    "Accept-Language": "ja-JP",
  });

  await installLcpNotifications(page);

  // サーバの起動
  const server = app.listen(PORT, () => {
    console.log(`App listening on port ${PORT}`);
  });

  // WebSocketサーバのインスタンス
  const wss: WebSocketServer = new WebSocketServer({
    server,
    perMessageDeflate: {
      zlibDeflateOptions: {
        chunkSize: 1024,
        memLevel: 7,
        level: 3,
      },
      zlibInflateOptions: {
        chunkSize: 10 * 1024,
      },
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
      serverMaxWindowBits: 10,
      concurrencyLimit: 10,
      threshold: 1024,
    },
  });

  // WebSocketサーバの処理
  // 全接続で同じ Page を使うため、遷移と撮影を直列化する。
  let queue = Promise.resolve();
  wss.on("connection", (ws: WebSocket) => {
    console.log("Client connected.");

    // リクエストの処理
    ws.on("message", (data) => {
      const text =
        data instanceof ArrayBuffer
          ? Buffer.from(data).toString("utf8")
          : Array.isArray(data)
            ? Buffer.concat(data).toString("utf8")
            : data.toString("utf8");
      queue = queue
        .then(async () => {
          let req: WSRequest;
          try {
            req = JSON.parse(text);
          } catch (error) {
            console.error("Invalid WS message (JSON parse failed)", error);
            return;
          }
          switch (req.action) {
            case "image":
              await getImage(req);
              return;
            case "lcp":
              await processSentLcp(req);
              return;
            case "scroll":
              await scrollBrowser(req);
              return;
            case "click":
              await clickBrowser(req);
              return;
            default:
              return;
          }
        })
        .catch((error) => {
          console.error("WS handler error", error);
        });
    });

    /**
     * スクリーンショットを撮影してクライアントに送信
     * @param req リクエスト情報
     */
    const getImage = async (req: WSRequest): Promise<void> => {
      const profile = await lcpRepository.find(req.url);
      const { candidate } = await navigateForCapture(
        page,
        req.url,
        profile?.xpath,
      );
      const finalUrl = page.url();
      await urlRepository.save(finalUrl);
      await urlRepository.incrementAccessNumByUrl(finalUrl);
      if (!profile && candidate !== undefined) {
        await lcpRepository.save(req.url, finalUrl, candidate);
      }

      await page.evaluate(() => {
        window.scrollTo(0, 0);
      });

      await sendViewport();
    };

    /**
     * クライアントから送られてきたLCPをDBに保存
     * @param LCP
     */
    const processSentLcp = async (req: WSRequest): Promise<void> => {
      const accesedUrl: string = page.url();
      const imageLcp: number = req.lcp;
      const urlEntity: UrlEntity = await urlRepository.findByUrl(accesedUrl);
      if (urlEntity.image_lcp < 0) {
        await urlRepository.updateImageLcpByUrl(accesedUrl, imageLcp);
      }
    };

    /**
     * クライアントがスクロール時の処理
     * @param スクロール量
     */
    const scrollBrowser = async (req: WSRequest): Promise<void> => {
      // スクロール
      await page.evaluate((scrollAmount) => {
        window.scrollBy(0, scrollAmount);
      }, req.scrollAmount);

      await sendViewport();
    };

    /**
     * クライアントのクリックを転送し、更新後のビューポート画像を送信する。
     */
    const clickBrowser = async (req: WSRequest): Promise<void> => {
      const navigation = page
        .waitForNavigation({ waitUntil: "domcontentloaded", timeout: 30000 })
        .catch(() => null);
      await page.mouse.click(req.x, req.y);
      await Promise.race([
        navigation,
        new Promise((resolve) => setTimeout(resolve, 300)),
      ]);

      await sendViewport();
    };

    const sendViewport = async (): Promise<void> => {
      const screenshot = await page.screenshot({
        type: "webp",
        fullPage: false,
      });
      const res: WSResponse = {
        url: page.url(),
        img: screenshot,
        viewportWidth: device.viewport.width,
        viewportHeight: device.viewport.height,
        x: 0,
        y: 0,
      };
      ws.send(JSON.stringify(res));
    };
  });
}

// main関数を実行
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
