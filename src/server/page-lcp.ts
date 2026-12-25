export interface LcpCandidate {
  xpath: string | null;
  size: number;
  startTime: number;
}

interface PageWindow extends Window {
  notifySkpLcp: (
    navigationId: string,
    candidates: LcpCandidate[],
    largest: LcpCandidate | null,
  ) => Promise<boolean>;
  finishSkpLcp?: (navigationId: string) => LcpCandidate | null | undefined;
}

// evaluateOnNewDocument で実行するため、ページ側で使う関数はここにまとめる。
export function observePageLcp(navigationId: string, notify: boolean): void {
  if (window !== window.top) return;

  const pageWindow = window as unknown as PageWindow;
  let largest: LcpCandidate | null = null;

  function getXPath(element: Element): string {
    const parts: string[] = [];
    for (
      let current: Element | null = element;
      current;
      current = current.parentElement
    ) {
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

  function collect(entries: PerformanceEntry[]): LcpCandidate[] {
    return entries.map((entry) => {
      const paint = entry as LargestContentfulPaint;
      const candidate = {
        xpath: paint.element ? getXPath(paint.element) : null,
        size: paint.size,
        startTime: paint.startTime,
      };
      if (
        !largest ||
        candidate.size > largest.size ||
        (candidate.size === largest.size &&
          candidate.startTime >= largest.startTime)
      ) {
        largest = candidate;
      }
      return candidate;
    });
  }

  const observer = new PerformanceObserver((list) => {
    const candidates = collect(list.getEntries());
    if (notify) {
      void pageWindow
        .notifySkpLcp(navigationId, candidates, largest)
        .then((matched) => {
          if (matched) pageWindow.finishSkpLcp?.(navigationId);
        })
        .catch(() => {});
    }
  });
  observer.observe({ type: "largest-contentful-paint", buffered: true });

  pageWindow.finishSkpLcp = (id) => {
    if (id !== navigationId) return undefined;
    collect(observer.takeRecords());
    observer.disconnect();
    delete pageWindow.finishSkpLcp;
    return largest;
  };
}

export function finishPageLcp(
  navigationId: string,
): LcpCandidate | null | undefined {
  return (window as unknown as PageWindow).finishSkpLcp?.(navigationId);
}
