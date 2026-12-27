"use strcit";

import child_process from "child_process";
import fs from "fs";
import puppeteer from "puppeteer";

const FILE_PATH = "./first.json";

const urlList = [
  "Google", "https://www.google.com/",
  "Yahoo! JAPAN", "https://m.yahoo.co.jp/",
  "YouTube", "https://m.youtube.com/",
  "Yahoo!ニュース", "https://news.yahoo.co.jp/",
  "X", "https://x.com/?mx=2",
  "Amazon", "https://www.amazon.co.jp/",
  "NTTドコモ", "https://www.docomo.ne.jp/",
  "楽天市場", "https://www.rakuten.co.jp/",
  "Bing", "https://www.bing.com/",
  "Instagram", "https://www.instagram.com/",
  "pixiv", "https://www.pixiv.net/",
  "note", "https://note.com/",
  "Google日本", "https://www.google.co.jp/",
  "Wikipedia", "https://www.wikipedia.org/",
  "Gemini", "https://gemini.google.com/",
  "アメブロ", "https://ameblo.jp/",
  "トリル", "https://trilltrill.jp/",
  "Rakuten", "https://www.rakuten.com/",
  "Microsoft Cloud", "https://cloud.microsoft/",
  "食べログ", "https://tabelog.com/",
  "Yahoo!天気", "https://weather.yahoo.co.jp/weather/",
  "tenki.jp", "https://tenki.jp/lite/",
  "Yahoo!ショッピング", "https://shopping.yahoo.co.jp/",
  "LINE", "https://line.me/",
  "GameWith", "https://gamewith.jp/",
  "ブログ", "https://blog.jp/",
  "ウェザーニュース", "https://weathernews.jp/",
  "fc2", "https://fc2.com/",
  "クロネコヤマト", "https://www.kuronekoyamato.co.jp/",
  "日刊スポーツ", "https://www.nikkansports.com/"
];

const netSpeedList = [
  {
    speed: 128,
    config: {
      downloadThroughput: 16000,
      uploadThroughput: 16000,
      latency: 0,
      offline: false,
    },
  },
  {
    speed: 200,
    config: {
      downloadThroughput: 25000,
      uploadThroughput: 25000,
      latency: 0,
      offline: false,
    },
  },
  {
    speed: 300,
    config: {
      downloadThroughput: 37500,
      uploadThroughput: 37500,
      latency: 0,
      offline: false,
    },
  },
  {
    speed: 1024,
    config: {
      downloadThroughput: 128000,
      uploadThroughput: 128000,
      latency: 0,
      offline: false,
    },
  },
];

async function measure() {
  for (let i = 0; i < netSpeedList.length; i++) {
    // for (let i = 0; i < 1; i++) {
    for (let j = 0; j < urlList.length; j++) {
      for (let k = 0; k < 25; k++) {
        const result = JSON.parse(fs.readFileSync(FILE_PATH, "utf-8"));
        // 1回目用
        child_process.exec("rm ../json.db");
        const process2 = child_process.spawn("npm", ["run", "start"]);
        // await new Promise((resolve, reject) => {
        //   child_process.exec("rm ../json.db", (err) => {
        //     if (err) reject(err);
        //     child_process.spawn("npm", ["start"]);
        //     resolve();
        //   });
        // });

        // 2回目用
        // child_process.spawn("npm", ["start"]);

        const browser = await puppeteer.launch({
          headless: false,
          ignoreHTTPSErrors: true,
          args: ["--lang=ja"],
        });
        const page = await browser.newPage();
        await page.setViewport({
          height: 667,
          width: 375,
          deviceScaleFactor: 2,
          isMobile: true,
        });
        await page.setUserAgent(
          "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
        );

        const cdpSession = await page.createCDPSession();
        await cdpSession.send(
          "Network.emulateNetworkConditions",
          netSpeedList[i].config,
        );

        await new Promise((resolve) => setTimeout(resolve, 2000));
        await page.goto(`http://localhost:3000/evaluation?url=${urlList[j]}`);

        const lcp = await new Promise((resolve) => {
          page.on("console", async (msg) => {
            if (msg.type() === "trace") {
              resolve(msg.text());
            }
          });
        });

        const data = {
          url: urlList[j],
          speed: netSpeedList[i].speed,
          lcp: lcp,
        };
        console.log(data);
        await result.push(data);
        fs.writeFileSync(FILE_PATH, JSON.stringify(result));

        await browser.close();
        process2.kill();
        child_process.exec("kill -9 $(lsof -ti :3000)");
      }
    }
  }
}

measure().catch((error) => {
  console.error(error);
  process.exit(1);
});
