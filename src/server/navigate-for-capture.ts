import { randomUUID } from "node:crypto";
import type { HTTPResponse, Page } from "puppeteer";
import { finishPageLcp, observePageLcp } from "./page-lcp";
import type { LcpCandidate } from "./page-lcp";

const lcpListeners = new WeakMap<
  Page,
  (id: string, candidates: LcpCandidate[]) => boolean
>();

export function canCaptureResponse(response: HTTPResponse): boolean {
  // 304 の場合、ブラウザはキャッシュ済みのドキュメントを描画する。
  return response.ok() || response.status() === 304;
}

export async function installLcpNotifications(page: Page): Promise<void> {
  await page.exposeFunction(
    "notifySkpLcp",
    (id: string, candidates: LcpCandidate[]) => {
      return lcpListeners.get(page)?.(id, candidates) ?? false;
    },
  );
}

export async function navigateForCapture(
  page: Page,
  url: string,
  savedXPath?: string | null,
) {
  const navigationId = randomUUID();
  const script = await page.evaluateOnNewDocument(
    observePageLcp,
    navigationId,
    Boolean(savedXPath),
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

  function rememberMainResponse(response: HTTPResponse): void {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
      mainResponse = response;
    }
  }

  if (savedXPath) {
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
    return { ...ready, candidate, startedAt, readyAt };
  } finally {
    controller.abort();
    lcpListeners.delete(page);
    page.off("response", rememberMainResponse);
    await page
      .removeScriptToEvaluateOnNewDocument(script.identifier)
      .catch(() => {});
  }
}
