import sharp from "sharp";

export const MIN_WEBP_SCORE = 70;

export interface WebpMeasurement {
  quality: number;
  score: number;
  bytes: number;
}

// 計測と配信で同じエンコーダを使う。全水準が閾値未満なら可逆圧縮にする。
export function encodeWebp(
  png: Buffer,
  quality: number | null,
): Promise<Buffer> {
  return sharp(png)
    .webp(quality === null ? { lossless: true } : { quality })
    .toBuffer();
}

async function decodeRgb(image: Buffer) {
  const { data, info } = await sharp(image)
    .flatten({ background: "white" })
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
}

export async function measureWebp(
  png: Buffer,
  signal?: AbortSignal,
): Promise<WebpMeasurement[]> {
  const { createPool } = await import("bytecut-ssimulacra2");
  const reference = await decodeRgb(png);
  const pool = createPool({ size: 1 });
  try {
    const measurements: WebpMeasurement[] = [];
    for (let quality = 10; quality <= 100; quality += 10) {
      signal?.throwIfAborted();
      const webp = await encodeWebp(png, quality);
      const score = await pool.score(reference, await decodeRgb(webp));
      if (!Number.isFinite(score)) throw new Error("Invalid SSIMULACRA2 score");
      measurements.push({ quality, score, bytes: webp.length });
    }
    return measurements;
  } finally {
    await pool.close();
  }
}
