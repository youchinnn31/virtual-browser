"use strict";

let startTime = 0;
let endTime = 0;
let lcp = 0;
let frameId = 0;

/**
 * 送信ボダン要素の取得
 * @return Button要素
 */
const getButton = (id: string): HTMLButtonElement => {
  const urlButton: HTMLElement | null = document.getElementById(id);
  if (urlButton instanceof HTMLButtonElement) {
    return urlButton;
  }
  throw new Error();
};

/**
 * アドレスバー要素の取得
 * @return Input要素
 */
const getUrlInput = (): HTMLInputElement => {
  const urlInput: HTMLElement | null = document.getElementById("url-input");
  if (urlInput instanceof HTMLInputElement) {
    return urlInput;
  }
  throw new Error();
};

/**
 * Canvas要素の取得
 * @return Canvas要素
 */
const getBrowser = (): HTMLCanvasElement => {
  const browser: HTMLElement | null = document.getElementById("browser");
  if (browser instanceof HTMLCanvasElement) {
    return browser;
  }
  throw new Error();
};

/**
 * canvasに画像をレンダリング
 * @param blob 画像のBlob形式
 * @param viewportWidth 撮影時のビューポート幅
 * @param viewportHeight 撮影時のビューポート高さ
 */
const renderSite = (
  blob: Blob,
  viewportWidth: number,
  viewportHeight: number,
  quality: number | null,
): void => {
  const id = ++frameId;
  const ctx: CanvasRenderingContext2D = browser.getContext("2d")!;
  const image: HTMLImageElement = new Image();
  const imgUrl: string = URL.createObjectURL(blob);

  // 画像がloadされた場合
  image.addEventListener("load", () => {
    URL.revokeObjectURL(imgUrl);
    if (id !== frameId) return;
    if (
      browser.width !== image.naturalWidth ||
      browser.height !== image.naturalHeight
    ) {
      browser.width = image.naturalWidth;
      browser.height = image.naturalHeight;
    }
    ctx.drawImage(image, 0, 0);
    pageViewport = { width: viewportWidth, height: viewportHeight };
    endTime = performance.now();
    imageSize.value = `${blob.size.toLocaleString("ja-JP")} B（${image.naturalWidth} × ${image.naturalHeight} px）`;
    imageQuality.value = quality === null ? "可逆" : String(quality);
    if (lcp === 0) {
      lcp = endTime - startTime;
      const data = {
        action: "lcp",
        lcp: lcp,
      };
      webSocket.send(JSON.stringify(data));
    }
  });
  image.addEventListener("error", () => URL.revokeObjectURL(imgUrl));
  image.src = imgUrl;
};

const wsScheme = location.protocol === "https:" ? "wss://" : "ws://";
const webSocket = new WebSocket(wsScheme + location.host);
const browser: HTMLCanvasElement = getBrowser();
const urlButton: HTMLButtonElement = getButton("url-button");
const urlInput: HTMLInputElement = getUrlInput();
let pageViewport: { width: number; height: number } | null = null;
const imageSize = document.querySelector<HTMLOutputElement>("#image-size")!;
const imageQuality =
  document.querySelector<HTMLOutputElement>("#image-quality")!;

// 送信ボダンが押されたときの処理
urlButton.addEventListener("click", () => {
  frameId++;
  lcp = 0;
  startTime = performance.now();
  const url: string = urlInput.value;

  const data: object = {
    action: "image",
    url: url,
  };
  webSocket.send(JSON.stringify(data));
});

// Canvasの表示座標を、サーバ側ビューポートと同じ内部座標へ変換する。
browser.addEventListener("click", (event) => {
  if (!pageViewport) return;
  const rect: DOMRect = browser.getBoundingClientRect();
  const x = (event.clientX - rect.left) * (pageViewport.width / rect.width);
  const y = (event.clientY - rect.top) * (pageViewport.height / rect.height);
  webSocket.send(JSON.stringify({ action: "click", x, y }));
});

let scrollStartY: number;
// スクロール開始時の処理
browser.addEventListener("touchstart", (event) => {
  scrollStartY = event.touches[0]?.clientY ?? -1;
});

// スクロール終了時の処理
browser.addEventListener("touchend", (event) => {
  const scrollEndY: number = event.changedTouches[0]?.clientY ?? -1;

  // スクロールされた場合
  if (pageViewport && scrollStartY > 0 && scrollEndY > 0) {
    const scrollAmount =
      (scrollStartY - scrollEndY) *
      (pageViewport.height / browser.getBoundingClientRect().height);
    const data = {
      action: "scroll",
      scrollAmount: scrollAmount,
    };
    webSocket.send(JSON.stringify(data));
  }
});

// 画像をサーバから取得した際の処理
webSocket.onmessage = (event) => {
  const res = JSON.parse(event.data);
  const arrayBuffer = new Uint8Array(res.img.data);
  const blob: Blob = new Blob([arrayBuffer.buffer], { type: "image/webp" });
  // リダイレクト後も、再送時には同じURLの計測結果を使う。
  urlInput.value = res.requestUrl ?? res.url;
  renderSite(blob, res.viewportWidth, res.viewportHeight, res.quality);
};

// モバイル端末の情報をサーバに送信する
webSocket.addEventListener("open", () => {
  const browserTop: number = browser.getBoundingClientRect().top;
  const width: number = Math.trunc(
    browser.clientWidth / window.devicePixelRatio,
  );
  const height: number = Math.trunc(
    (window.innerHeight - browserTop) / window.devicePixelRatio,
  );
  const data = {
    action: "init",
    userAgent: window.navigator.userAgent,
    width: width,
    height: height,
  };
  browser.width = width;
  browser.height = height;
  webSocket.send(JSON.stringify(data));
});
