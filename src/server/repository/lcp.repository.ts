import type { Database } from "sqlite3";
import type { LcpCandidate } from "../page-lcp";

export class LcpRepository {
  constructor(private readonly db: Database) {}

  async initialize(): Promise<void> {
    // 旧来の lcp には面積がないため、初回の判定結果はリクエスト URL ごとに保存する。
    const schema = `
      CREATE TABLE IF NOT EXISTS lcp_profiles (
        url TEXT PRIMARY KEY, final_url TEXT NOT NULL,
        xpath TEXT, size REAL, start_time REAL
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

  async find(url: string): Promise<{ xpath: string | null } | undefined> {
    return new Promise((resolve, reject) => {
      this.db.get(
        "SELECT xpath FROM lcp_profiles WHERE url = ?",
        url,
        (error, row: { xpath: string | null } | undefined) => {
          if (error) reject(error);
          else resolve(row);
        },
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
        "INSERT INTO lcp_profiles (url, final_url, xpath, size, start_time) VALUES (?, ?, ?, ?, ?) ON CONFLICT(url) DO NOTHING",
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
