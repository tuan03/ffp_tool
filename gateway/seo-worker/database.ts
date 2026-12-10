export interface WorkerSql {
  query(sql: string, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

export interface WorkerDatabase {
  transaction<T>(operation: (sql: WorkerSql) => Promise<T>, claimRunId?: string): Promise<T>;
  /** Lock-free read transaction on the same schema; callers fall back to transaction() when omitted. */
  read?<T>(operation: (sql: WorkerSql) => Promise<T>): Promise<T>;
}
