import type { Db, RunResult, SqlParam } from "./db.ts";

/**
 * Thin Cloudflare D1 adapter implementing the shared async Db interface.
 * Keeps Workers bundle completely free of any node:* imports.
 */
export class D1Adapter implements Db {
  constructor(private readonly db: D1Database) {}

  async all<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
    const result = await stmt.all<T>();
    return result.results ?? [];
  }

  async first<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T | null> {
    const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
    const row = await stmt.first<T>();
    return row ?? null;
  }

  async run(sql: string, params: SqlParam[] = []): Promise<RunResult> {
    const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
    const result = await stmt.run();
    return {
      changes: result.meta?.changes ?? 0,
      lastInsertRowid: result.meta?.last_row_id,
    };
  }

  async exec(sql: string): Promise<void> {
    await this.db.exec(sql);
  }
}
