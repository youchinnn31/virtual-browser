import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import ExcelJS from "exceljs";
import puppeteer, { KnownDevices } from "puppeteer";

const defaultSites = [
  ["Google", "https://www.google.com/"],
  ["Yahoo! JAPAN", "https://m.yahoo.co.jp/"],
  ["YouTube", "https://m.youtube.com/"],
  ["Yahoo!ニュース", "https://news.yahoo.co.jp/"],
  ["X", "https://x.com/?mx=2"],
  ["Amazon", "https://www.amazon.co.jp/"],
  ["NTTドコモ", "https://www.docomo.ne.jp/"],
  ["楽天市場", "https://www.rakuten.co.jp/"],
  ["Bing", "https://www.bing.com/"],
  ["Instagram", "https://www.instagram.com/"],
  ["pixiv", "https://www.pixiv.net/"],
  ["note", "https://note.com/"],
  ["Google日本", "https://www.google.co.jp/"],
  ["Wikipedia", "https://www.wikipedia.org/"],
  ["Gemini", "https://gemini.google.com/"],
  ["アメブロ", "https://ameblo.jp/"],
  ["トリル", "https://trilltrill.jp/"],
  ["Rakuten", "https://www.rakuten.com/"],
  ["Microsoft Cloud", "https://cloud.microsoft/"],
  ["食べログ", "https://tabelog.com/"],
  ["Yahoo!天気", "https://weather.yahoo.co.jp/weather/"],
  ["tenki.jp", "https://tenki.jp/lite/"],
  ["Yahoo!ショッピング", "https://shopping.yahoo.co.jp/"],
  ["LINE", "https://line.me/"],
  ["GameWith", "https://gamewith.jp/"],
  ["ブログ", "https://blog.jp/"],
  ["ウェザーニュース", "https://weathernews.jp/"],
  ["fc2", "https://fc2.com/"],
  ["クロネコヤマト", "https://www.kuronekoyamato.co.jp/"],
  ["日刊スポーツ", "https://www.nikkansports.com/"]
];

function integerSetting(name, fallback, minimum) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < minimum || value > 2147483647) {
    throw new Error(
      `${name} は ${minimum}～2147483647 の整数で指定してください`,
    );
  }
  return value;
}

const repeatCount = integerSetting("REPEAT_COUNT", 5, 1);
const postIdleMs = integerSetting("POST_IDLE_OBSERVATION_MS", 2000, 0);
const timeoutMs = integerSetting("NAVIGATION_TIMEOUT_MS", 120000, 0);
const outputPath = resolve(process.env.OUTPUT_XLSX ?? "lcp-networkidle2.xlsx");
const urls = process.argv.slice(2);
const sites = urls.length
  ? urls.map((input) => {
      const url = new URL(input);
      if (!["http:", "https:"].includes(url.protocol))
        throw new Error("HTTP(S) URLを指定してください");
      return [url.href, url.href];
    })
  : defaultSites;

function installObserver(savedXPath) {
  if (window !== window.top) return;
  const history = [];
  let largest = null;

  function xpath(element) {
    const parts = [];
    for (let current = element; current; current = current.parentElement) {
      let index = 1;
      for (
        let sibling = current.previousElementSibling;
        sibling;
        sibling = sibling.previousElementSibling
      ) {
        if (sibling.localName === current.localName) index++;
      }
      parts.unshift(`${current.localName}[${index}]`);
    }
    return "/" + parts.join("/");
  }

  function collect(entries, notify) {
    const detectedMs = performance.now();
    const updates = entries.map((entry) => {
      const candidate = {
        lcpMs: entry.startTime,
        detectedMs,
        xpath: entry.element ? xpath(entry.element) : null,
        element: entry.element?.localName ?? null,
        size: entry.size,
      };
      if (
        !largest ||
        candidate.size > largest.size ||
        (candidate.size === largest.size && candidate.lcpMs >= largest.lcpMs)
      ) {
        largest = candidate;
      }
      history.push(candidate);
      return candidate;
    });
    if (notify && savedXPath && updates.length) {
      void window.reportLcpCandidates(updates).catch(() => {});
    }
  }
  const observer = new PerformanceObserver((list) =>
    collect(list.getEntries(), true),
  );
  observer.observe({ type: "largest-contentful-paint", buffered: true });
  window.finishLcpMeasurement = () => {
    collect(observer.takeRecords(), false);
    observer.disconnect();
    return { origin: performance.timeOrigin, history, largest };
  };
}

async function measure(context, url, savedXPath, initial) {
  const page = await context.newPage();
  let match;
  let responseReady = false;
  let idleAt;
  let error;
  let data;
  try {
    await page.emulate(KnownDevices["Pixel 5"]);
    await page.setCacheEnabled(false);
    await page.setExtraHTTPHeaders({ "Accept-Language": "ja-JP" });
    page.on("response", (response) => {
      const request = response.request();
      if (
        request.isNavigationRequest() &&
        request.frame() === page.mainFrame()
      ) {
        responseReady = response.ok() || response.status() === 304;
      }
    });
    await page.exposeFunction("reportLcpCandidates", (updates) => {
      if (!responseReady || !savedXPath || match || !Array.isArray(updates))
        return;
      const candidate = updates.find((entry) => entry?.xpath === savedXPath);
      if (candidate)
        match = {
          candidate,
          receivedAt: performance.timeOrigin + performance.now(),
        };
    });
    await page.evaluateOnNewDocument(installObserver, savedXPath);
    // 一致後も遷移を中断せず、同じアクセスで networkidle2 を取得する。
    const response = await page.goto(url, {
      waitUntil: "networkidle2",
      timeout: timeoutMs,
    });
    idleAt = performance.timeOrigin + performance.now();
    if (!response || (!response.ok() && response.status() !== 304)) {
      throw new Error(`HTTP ${response?.status() ?? "responseなし"}`);
    }
    if (!initial && postIdleMs) await delay(postIdleMs);
    data = await page.evaluate(() => window.finishLcpMeasurement());
  } catch (cause) {
    error = cause.message;
    data = await page
      .evaluate(() => window.finishLcpMeasurement?.())
      .catch(() => null);
  } finally {
    await page.close();
  }

  const history = data?.history ?? [];
  const first = history[0];
  const last = history.at(-1);
  const networkIdleMs = data && idleAt != null ? idleAt - data.origin : null;
  const receivedMs = data && match ? match.receivedAt - data.origin : null;
  const earlyMatched = match && match.receivedAt < idleAt;
  const startMs = error ? null : earlyMatched ? receivedMs : networkIdleMs;
  const differenceMs = startMs == null ? null : networkIdleMs - startMs;
  return {
    error,
    history,
    savedXPath: initial && !error ? (data.largest?.xpath ?? null) : savedXPath,
    lcpMs: first?.lcpMs,
    detectedMs: first?.detectedMs,
    networkIdleMs,
    matchedLcpMs: match?.candidate.lcpMs,
    matchDetectedMs: match?.candidate.detectedMs,
    receivedMs,
    finalLcpMs: last?.lcpMs,
    startMs,
    startReason: error
      ? null
      : earlyMatched
        ? "保存XPath一致"
        : match
          ? "networkidle2（先に開始判定）"
          : savedXPath
            ? "networkidle2（XPath不一致）"
            : "networkidle2（登録XPathなし）",
    differenceMs,
    reductionRate:
      differenceMs != null && networkIdleMs > 0
        ? (differenceMs / networkIdleMs) * 100
        : null,
    firstGapMs:
      first && networkIdleMs != null ? networkIdleMs - first.lcpMs : null,
    finalGapMs:
      last && networkIdleMs != null ? networkIdleMs - last.lcpMs : null,
  };
}

function mean(values) {
  const valid = values.filter(Number.isFinite);
  return valid.length
    ? valid.reduce((sum, value) => sum + value, 0) / valid.length
    : null;
}

function summarize(name, trials) {
  const successful = trials.filter((trial) => !trial.error);
  const average = (key) => mean(successful.map((trial) => trial[key]));
  const gap = average("differenceMs");
  const variance = mean(
    successful.map((trial) => (trial.differenceMs - gap) ** 2),
  );
  return [
    name,
    average("lcpMs"),
    average("detectedMs"),
    average("networkIdleMs"),
    gap,
    variance == null ? null : Math.sqrt(variance),
    average("reductionRate"),
    successful.filter((trial) => trial.startReason === "保存XPath一致").length,
    successful.length,
    average("firstGapMs"),
    average("finalGapMs"),
    successful.filter((trial) => trial.finalGapMs < 0).length,
  ];
}

const workbook = new ExcelJS.Workbook();
function sheet(name, headers) {
  const table = workbook.addWorksheet(name, {
    views: [{ state: "frozen", ySplit: 1 }],
  });
  table.addRow(headers).font = { bold: true };
  table.autoFilter = { from: "A1", to: { row: 1, column: headers.length } };
  headers.forEach((header, index) => {
    const column = table.getColumn(index + 1);
    column.width = /URL|XPath|計測状態/.test(header)
      ? 45
      : Math.max(16, header.length * 2 + 2);
    if (/\(ms\)|\(%\)/.test(header)) column.numFmt = "0.000";
  });
  return table;
}

const results = sheet("計測結果", [
  "サイト名",
  "URL",
  "計測回数",
  "最初のLCP発生時刻(ms)",
  "最初のLCP検出時刻(ms)",
  "networkidle2検出時刻(ms)",
  "短縮時間(ms)",
  "短縮率(%)",
  "計測状態",
  "開始理由",
  "処理開始採用時刻(ms)",
  "XPath一致LCP発生時刻(ms)",
  "XPath一致検出時刻(ms)",
  "計測終了時点LCP(ms)",
  "登録XPath",
  "XPath一致受信時刻(ms)",
  "networkidle2－最初のLCP(ms)",
  "networkidle2－終了時点LCP(ms)",
]);
const summary = sheet("サイト別集計", [
  "サイト名",
  "平均LCP発生時刻(ms)",
  "平均LCP検出時刻(ms)",
  "平均networkidle2検出時刻(ms)",
  "平均短縮時間(ms)",
  "短縮時間の標準偏差(ms)",
  "平均短縮率(%)",
  "保存XPath一致で先行開始した回数",
  "成功回数",
  "平均networkidle2－最初のLCP(ms)",
  "平均networkidle2－終了時点LCP(ms)",
  "networkidle2が終了時点LCPより先の回数",
]);
const history = sheet("LCP更新履歴", [
  "区分",
  "サイト名",
  "URL",
  "計測回数",
  "更新番号",
  "LCP発生時刻(ms)",
  "LCP検出時刻(ms)",
  "XPath",
  "要素",
  "size",
  "networkidle2検出時刻(ms)",
  "計測終了時点LCP(ms)",
  "登録XPath",
  "計測状態",
]);

function record(name, url, run, trial) {
  const status = trial.error ? `失敗: ${trial.error}` : "成功";
  if (run) {
    results.addRow([
      name,
      url,
      run,
      trial.lcpMs,
      trial.detectedMs,
      trial.networkIdleMs,
      trial.differenceMs,
      trial.reductionRate,
      status,
      trial.startReason,
      trial.startMs,
      trial.matchedLcpMs,
      trial.matchDetectedMs,
      trial.finalLcpMs,
      trial.savedXPath,
      trial.receivedMs,
      trial.firstGapMs,
      trial.finalGapMs,
    ]);
  }
  const updates = trial.history.length ? trial.history : [{}];
  updates.forEach((entry, index) =>
    history.addRow([
      run ? "再アクセス" : "初回登録",
      name,
      url,
      run,
      trial.history.length ? index + 1 : null,
      entry.lcpMs,
      entry.detectedMs,
      entry.xpath,
      entry.element,
      entry.size,
      trial.networkIdleMs,
      trial.finalLcpMs,
      trial.savedXPath,
      status,
    ]),
  );
}

async function save() {
  await mkdir(dirname(outputPath), { recursive: true });
  const temporary = `${outputPath}.${process.pid}.tmp`;
  try {
    await workbook.xlsx.writeFile(temporary);
    await rename(temporary, outputPath);
  } finally {
    await rm(temporary, { force: true });
  }
}

const browser = await puppeteer.launch({
  headless: "new",
  ignoreHTTPSErrors: true,
  args: [
    "--lang=ja",
    ...(process.env.EVALUATION_NO_SANDBOX === "1" ? ["--no-sandbox"] : []),
  ],
});
const summaries = [];
try {
  for (const [name, url] of sites) {
    const context = await browser.createIncognitoBrowserContext();
    try {
      const initial = await measure(context, url, null, true);
      record(name, url, 0, initial);
      await save();
      const trials = [];
      for (let run = 1; run <= repeatCount; run++) {
        const trial = await measure(context, url, initial.savedXPath, false);
        trials.push(trial);
        record(name, url, run, trial);
        console.log(
          `${name} ${run}/${repeatCount}: ${trial.error ?? trial.startReason}`,
        );
        await save();
      }
      const row = summarize(name, trials);
      summaries.push(row);
      summary.addRow(row);
    } finally {
      await context.close();
    }
  }
  summary.addRow([
    `${sites.length}サイト算術平均`,
    ...summaries[0].slice(1).map((_, index) => {
      const values = summaries.map((row) => row[index + 1]);
      return [7, 8, 11].includes(index + 1)
        ? values.reduce((sum, value) => sum + value, 0)
        : mean(values);
    }),
  ]);
  await save();
  console.log(`計測結果を保存しました: ${outputPath}`);
} finally {
  await browser.close();
}
