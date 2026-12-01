export type SqlParam = string | number | null;

export interface RunResult {
  changes: number;
  lastInsertRowid?: number;
}

export interface DbStatement {
  sql: string;
  params?: SqlParam[];
}

export class DbBudgetExceededError extends Error {
  constructor() {
    super("d1_query_budget_exceeded");
  }
}

export interface Db {
  readonly remainingQueries?: number;
  reserveQueries?(count: number): () => void;
  all<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T[]>;
  first<T = Record<string, unknown>>(sql: string, params?: SqlParam[]): Promise<T | null>;
  run(sql: string, params?: SqlParam[]): Promise<RunResult>;
  batch(statements: DbStatement[]): Promise<RunResult[]>;
  exec(sql: string): Promise<void>;
}
