"use strict";

/**
 * WebSocketのレスポンス情報
 */
export interface WSResponse {
  /** サーバがアクセスしたURL */
  url: string;
  /** スクショデータ */
  img: Buffer;
  /** 撮影時のCSSビューポート寸法 */
  viewportWidth: number;
  viewportHeight: number;
  /** コンテンツのx座標 */
  x: number;
  /** コンテンツのy座標 */
  y: number;
}
