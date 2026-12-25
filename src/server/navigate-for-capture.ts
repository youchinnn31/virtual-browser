import { randomUUID } from "node:crypto";
import type { HTTPResponse, Page } from "puppeteer";
import { finishPageLcp, observePageLcp } from "./page-lcp";
import type { LcpCandidate } from "./page-lcp";

const lcpListeners = new WeakMap<
  Page,
  (
    id: string,
    candidates: LcpCandidate[],
    largest: LcpCandidate | null,
  ) => boolean
>();

export function canCaptureResponse(response: HTTPResponse): boolean {
  // 304 の場合、ブラウザはキャッシュ済みのドキュメントを描画する。
  return response.ok() || response.status() === 304;
}

export async function installLcpNotifications(page: Page): Promise<void> {
  await page.exposeFunction(
    "notifySkpLcp",
    (id: string, candidates: LcpCandidate[], largest: LcpCandidate | null) => {
      return lcpListeners.get(page)?.(id, candidates, largest) ?? false;
    },
  );
}

export async function navigateForCapture(
  page: Page,
  url: string,
  savedXPath?: string | null,
  captureReference = false,
) {
  const navigationId = randomUUID();
  const script = await page.evaluateOnNewDocument(
    observePageLcp,
    navigationId,
    Boolean(savedXPath) || captureReference,
  );
  const controller = new AbortController();
  type Match = {
    response: HTTPResponse;
    candidate: LcpCandidate;
    reason: "lcp";
  };
  let resolveLcpMatch: (match: Match) => void;
  const lcpMatch = new Promise<Match>((resolve) => {
    resolveLcpMatch = resolve;
  });
  let mainResponse: HTTPResponse | undefined;
  let reference:
    | { candidate: LcpCandidate; png: Promise<Buffer | undefined> }
    | undefined;

  function rememberMainResponse(response: HTTPResponse): void {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      mainResponse = response;
    }
  }

  if (captureReference) {
    lcpListeners.set(page, (id, candidates, largest) => {
      if (id !== navigationId || !largest || !Array.isArray(candidates))
        return false;
      // 同じ通知に複数の候補が含まれる場合、描画済みの画面を一度だけ撮影する。
      reference = {
        candidate: largest,
        png: page.screenshot({ type: "png" }).catch((error) => {
          console.error("LCP screenshot failed", error);
          return undefined;
        }),
      };
      return false;
    });
  } else if (savedXPath) {
    page.on("response", rememberMainResponse);
    lcpListeners.set(page, (id, candidates) => {
      if (
        id !== navigationId ||
        !mainResponse ||
        !canCaptureResponse(mainResponse)
      )
        return false;
      if (!Array.isArray(candidates)) return false;
      const candidate = candidates.find((entry) => entry?.xpath === savedXPath);
      if (!candidate) return false;
      resolveLcpMatch({ response: mainResponse, candidate, reason: "lcp" });
      return true;
    });
  }

  try {
    const startedAt = performance.now();
    // Puppeteer 21 の CDP 実装は signal を受け取るが、GoToOptions の型定義には含まれない。
    const options = {
      waitUntil: "networkidle2" as const,
      timeout: 0,
      signal: controller.signal,
    };
    const networkIdle = page
      .goto(url, options)
      .then((response) => ({ response, reason: "networkidle2" as const }));
    const ready = await Promise.race([networkIdle, lcpMatch]);
    const readyAt = performance.now();
    if (ready.response && !canCaptureResponse(ready.response)) {
      throw new Error(`HTTP ${ready.response.status()}`);
    }
    const candidate =
      ready.reason === "networkidle2"
        ? await page.evaluate(finishPageLcp, navigationId)
        : ready.candidate;
    // takeRecords() で初めて最大候補を取得した場合は、その場で撮影する。
    let referencePng: Buffer | undefined;
    if (captureReference && candidate) {
      const captured = reference?.candidate;
      if (
        captured?.startTime === candidate.startTime &&
        captured.size === candidate.size &&
        captured.xpath === candidate.xpath
      ) {
        referencePng = await reference?.png;
      } else {
        referencePng = await page.screenshot({ type: "png" });
      }
    }
    return { ...ready, candidate, startedAt, readyAt, referencePng };
  } finally {
    controller.abort();
    lcpListeners.delete(page);
    page.off("response", rememberMainResponse);
    await page
      .removeScriptToEvaluateOnNewDocument(script.identifier)
      .catch(() => {});
  }
}
