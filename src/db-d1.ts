import { DbBudgetExceededError, type Db, type DbStatement, type RunResult, type SqlParam } from "./db.ts";

/**
 * Thin Cloudflare D1 adapter implementing the shared async Db interface.
 * Keeps Workers bundle completely free of any node:* imports.
 */
export class D1Adapter implements Db {
  private queries = 0;
  private reserved = 0;

  constructor(private readonly db: D1Database, private readonly queryLimit = 50) {}

  get remainingQueries(): number {
    return Math.max(0, this.queryLimit - this.queries - this.reserved);
  }

  reserveQueries(count: number): () => void {
    if (this.remainingQueries < count) throw new DbBudgetExceededError();
    this.reserved += count;
    return () => { this.reserved -= count; };
  }

  private consume(): void {
    if (this.remainingQueries < 1) throw new DbBudgetExceededError();
    this.queries++;
  }

  async all<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    this.consume();
    const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
    const result = await stmt.all<T>();
    return result.results ?? [];
  }

  async first<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T | null> {
    this.consume();
    const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
    const row = await stmt.first<T>();
    return row ?? null;
  }

  async run(sql: string, params: SqlParam[] = []): Promise<RunResult> {
    this.consume();
    const stmt = params.length > 0 ? this.db.prepare(sql).bind(...params) : this.db.prepare(sql);
    const result = await stmt.run();
    return {
      changes: result.meta?.changes ?? 0,
      lastInsertRowid: result.meta?.last_row_id,
    };
  }

  async batch(statements: DbStatement[]): Promise<RunResult[]> {
    if (statements.length === 0) return [];
    this.consume();
    const prepared = statements.map(({ sql, params }) => {
      const stmt = this.db.prepare(sql);
      return params?.length ? stmt.bind(...params) : stmt;
    });
    const results = await this.db.batch(prepared);
    return results.map(({ meta }) => ({ changes: meta.changes ?? 0, lastInsertRowid: meta.last_row_id }));
  }

  async exec(sql: string): Promise<void> {
    this.consume();
    await this.db.exec(sql);
  }
}
