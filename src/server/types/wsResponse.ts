"use strict";

/**
 * WebSocketのレスポンス情報
 */
export interface WSResponse {
  /** サーバがアクセスしたURL */
  url: string;
  /** LCPとWebP品質の検索に使ったURL */
  requestUrl: string;
  /** スクショデータ */
  img: Buffer;
  /** WebP品質値。null は可逆圧縮 */
  quality: number | null;
  /** 撮影時のCSSビューポート寸法 */
  viewportWidth: number;
  viewportHeight: number;
  /** コンテンツのx座標 */
  x: number;
  /** コンテンツのy座標 */
  y: number;
}
