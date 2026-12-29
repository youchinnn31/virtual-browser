import type { Database } from "sqlite3";
import type { LcpCandidate } from "../page-lcp";
import type { WebpMeasurement } from "../webp-quality";
import { MIN_WEBP_SCORE } from "../webp-quality";

interface LcpProfile {
  xpath: string | null;
  quality: number | null;
  measured: number;
}

export class LcpRepository {
  constructor(private readonly db: Database) {}

  async initialize(): Promise<void> {
    // 旧来の lcp には面積がないため、初回の判定結果はリクエスト URL ごとに保存する。
    const schema = `
      CREATE TABLE IF NOT EXISTS lcp_profiles (
        url TEXT PRIMARY KEY, final_url TEXT NOT NULL,
        xpath TEXT, size REAL, start_time REAL
      );
      CREATE TABLE IF NOT EXISTS webp_measurements (
        url TEXT NOT NULL REFERENCES lcp_profiles(url),
        quality INTEGER NOT NULL, score REAL NOT NULL, bytes INTEGER NOT NULL,
        reference_bytes INTEGER NOT NULL,
        PRIMARY KEY (url, quality)
      );
      CREATE TRIGGER IF NOT EXISTS record_initial_lcp
      AFTER INSERT ON lcp_profiles WHEN NEW.start_time IS NOT NULL
      BEGIN
        INSERT INTO lcp(lcp, xpath, url_id)
        SELECT NEW.start_time, NEW.xpath, id FROM url WHERE url = NEW.final_url;
      END;
    `;
    await new Promise<void>((resolve, reject) => {
      this.db.exec(schema, (error) => (error ? reject(error) : resolve()));
    });
  }

  async find(url: string): Promise<LcpProfile | undefined> {
    return new Promise((resolve, reject) => {
      this.db.get(
        `SELECT p.xpath, COUNT(m.quality) AS measured,
          MIN(CASE WHEN m.score >= ${MIN_WEBP_SCORE} THEN m.quality END) AS quality
          FROM lcp_profiles p LEFT JOIN webp_measurements m ON m.url = p.url
          WHERE p.url = ? GROUP BY p.url`,
        url,
        (error, row: LcpProfile | undefined) => {
          if (error) reject(error);
          else resolve(row);
        },
      );
    });
  }

  async saveMeasurements(
    url: string,
    referenceBytes: number,
    measurements: WebpMeasurement[],
  ): Promise<void> {
    // 10水準を一括で保存し、途中の結果が再訪時に使われるのを防ぐ。
    await new Promise<void>((resolve, reject) => {
      this.db.run(
        `INSERT INTO webp_measurements (url, quality, score, bytes, reference_bytes)
         SELECT ?, value ->> 'quality', value ->> 'score', value ->> 'bytes', ?
         FROM json_each(?) WHERE true ON CONFLICT(url, quality) DO NOTHING`,
        [url, referenceBytes, JSON.stringify(measurements)],
        (error) => (error ? reject(error) : resolve()),
      );
    });
  }

  async save(
    url: string,
    finalUrl: string,
    candidate: LcpCandidate | null,
  ): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.db.run(
        `INSERT INTO lcp_profiles (url, final_url, xpath, size, start_time) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(url) DO UPDATE SET final_url = excluded.final_url, xpath = excluded.xpath,
           size = excluded.size, start_time = excluded.start_time
         WHERE NOT EXISTS (SELECT 1 FROM webp_measurements WHERE url = excluded.url)`,
        [
          url,
          finalUrl,
          candidate?.xpath ?? null,
          candidate?.size ?? null,
          candidate?.startTime ?? null,
        ],
        (error) => (error ? reject(error) : resolve()),
      );
    });
  }
}
