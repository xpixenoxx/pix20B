import type { Context } from "hono";
import type { AppEnv } from "../bindings";

export interface SqliteQueryPlanNode {
  readonly id: number;
  readonly parent: number;
  readonly notused: number;
  readonly detail: string;
}

export class UnindexedQueryError extends Error {
  public readonly sql: string;
  public readonly planDetails: readonly string[];

  constructor(sql: string, planDetails: readonly string[]) {
    super(
      `Unindexed SQLite table SCAN detected in EXPLAIN QUERY PLAN:\nSQL: ${sql}\nPlan:\n  - ${planDetails.join("\n  - ")}`
    );
    this.name = "UnindexedQueryError";
    this.sql = sql;
    this.planDetails = planDetails;
  }
}

export class D1RowBudgetExceededError extends Error {
  constructor(label: string, actualRowsRead: number, maxRowsBudget: number) {
    super(
      `D1 rows_read budget exceeded for '${label}': read ${String(actualRowsRead)} rows > budget ${String(maxRowsBudget)}`
    );
    this.name = "D1RowBudgetExceededError";
  }
}

/**
 * Determines whether an `EXPLAIN QUERY PLAN` node detail represents an unindexed full-table scan.
 * Allowed `SCAN` exceptions:
 * - `SCAN ... USING COVERING INDEX ...`
 * - `SCAN ... USING INDEX ...`
 * - `SCAN CONSTANT ROW`
 * Bare `SCAN <tableName>` (or `SCAN <tableName> AS <alias>`) is rejected immediately.
 */
export function isUnindexedTableScan(detail: string): boolean {
  const normalized = detail.trim();
  if (!/^SCAN\b/i.test(normalized)) {
    return false;
  }
  if (/^SCAN\s+CONSTANT\s+ROW\b/i.test(normalized)) {
    return false;
  }
  if (/\bUSING\s+(COVERING\s+)?INDEX\b/i.test(normalized)) {
    return false;
  }
  return true;
}

/**
 * Executes `EXPLAIN QUERY PLAN` against real Cloudflare D1 SQLite inside `workerd`
 * and fails if any step performs an unindexed `SCAN`.
 */
export async function explainQueryPlan(
  db: D1Database,
  sqlQuery: string,
  bindings: readonly unknown[] = []
): Promise<readonly SqliteQueryPlanNode[]> {
  const trimmed = sqlQuery.trim().replace(/;+$/, "");
  if (!/^(SELECT|WITH|UPDATE|DELETE)\b/i.test(trimmed)) {
    throw new Error("explainQueryPlan only accepts SELECT/WITH/UPDATE/DELETE statements");
  }
  // Safe static prefix over caller's parameterized query string; bindings remain bound via .bind(...)
  const explainSql = "EXPLAIN QUERY PLAN " + trimmed;
  const stmt = db.prepare(explainSql).bind(...bindings);
  const result = await stmt.all<SqliteQueryPlanNode>();
  return result.results;
}

export async function assertIndexedQuery(
  db: D1Database,
  sqlQuery: string,
  bindings: readonly unknown[] = []
): Promise<readonly SqliteQueryPlanNode[]> {
  const plan = await explainQueryPlan(db, sqlQuery, bindings);
  const details = plan.map((node) => node.detail);
  const hasFullScan = details.some((detail) => isUnindexedTableScan(detail));
  if (hasFullScan) {
    throw new UnindexedQueryError(sqlQuery, details);
  }
  return plan;
}

export function assertRowsReadBudget(
  meta: Pick<D1Meta, "rows_read">,
  maxRows: number,
  label = "query"
): void {
  if (meta.rows_read > maxRows) {
    throw new D1RowBudgetExceededError(label, meta.rows_read, maxRows);
  }
}

/**
 * Accumulates real D1 `meta.rows_read` & `meta.rows_written` onto the Hono request context
 * so every HTTP request emits exact D1 quota consumption in structured JSON telemetry.
 */
export function recordCoreD1Telemetry(
  c: Context<AppEnv>,
  meta: Pick<D1Meta, "rows_read" | "rows_written">
): void {
  c.set("d1CoreRowsRead", c.get("d1CoreRowsRead") + meta.rows_read);
  c.set("d1CoreRowsWritten", c.get("d1CoreRowsWritten") + meta.rows_written);
}
