import { DatabaseSync } from "node:sqlite";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Db, DbStatement, RunResult, SqlParam } from "./db.ts";

/**
 * Node.js 22 built-in node:sqlite adapter for zero-native-dependency VPS execution.
 * Only imported by node-server.ts and Node tests; never bundled into Cloudflare Workers.
 */
export class SqliteAdapter implements Db {
  readonly sqlite: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.sqlite = new DatabaseSync(dbPath);
    this.sqlite.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
  }

  async all<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T[]> {
    const stmt = this.sqlite.prepare(sql);
    return stmt.all(...params) as T[];
  }

  async first<T = Record<string, unknown>>(sql: string, params: SqlParam[] = []): Promise<T | null> {
    const stmt = this.sqlite.prepare(sql);
    const row = stmt.get(...params) as T | undefined;
    return row ?? null;
  }

  private runStatement(sql: string, params: SqlParam[] = []): RunResult {
    const stmt = this.sqlite.prepare(sql);
    const res = stmt.run(...params);
    return {
      changes: Number(res.changes ?? 0),
      lastInsertRowid: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : undefined,
    };
  }

  async run(sql: string, params: SqlParam[] = []): Promise<RunResult> {
    return this.runStatement(sql, params);
  }

  async batch(statements: DbStatement[]): Promise<RunResult[]> {
    if (statements.length === 0) return [];
    this.sqlite.exec("BEGIN");
    try {
      const results = statements.map(({ sql, params }) => this.runStatement(sql, params));
      this.sqlite.exec("COMMIT");
      return results;
    } catch (err) {
      this.sqlite.exec("ROLLBACK");
      throw err;
    }
  }

  async exec(sql: string): Promise<void> {
    this.sqlite.exec(sql);
  }

  migrate(migrationsDir: string): void {
    this.sqlite.exec(
      "CREATE TABLE IF NOT EXISTS _migrations (name TEXT PRIMARY KEY, applied_at INTEGER NOT NULL)",
    );
    const files = readdirSync(migrationsDir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const check = this.sqlite.prepare("SELECT 1 FROM _migrations WHERE name = ?");
    const mark = this.sqlite.prepare("INSERT INTO _migrations (name, applied_at) VALUES (?, ?)");
    for (const file of files) {
      if (check.get(file)) continue;
      const sql = readFileSync(join(migrationsDir, file), "utf8");
      this.sqlite.exec("BEGIN");
      try {
        this.sqlite.exec(sql);
        mark.run(file, Date.now());
        this.sqlite.exec("COMMIT");
      } catch (err) {
        this.sqlite.exec("ROLLBACK");
        throw err;
      }
    }
  }

  close(): void {
    this.sqlite.close();
  }
}
