import type { Context } from "hono";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import type { AppEnv, WorkerBindings } from "../bindings";
import { recordCoreD1Telemetry } from "./query-plan-guard";
import * as coreSchema from "./schema-core";

export type CoreDb = DrizzleD1Database<typeof coreSchema>;

export type D1MetaCallback = (
  meta: Pick<D1Meta, "rows_read" | "rows_written">
) => void;

interface AliasedRawSelect {
  readonly sql: string;
  readonly columnCount: number;
}

function isWordBoundary(ch: string | undefined): boolean {
  return ch === undefined || !/[A-Za-z0-9_]/.test(ch);
}

function stripTopLevelAsAlias(expr: string): string {
  let inSingle = false;
  let inDouble = false;
  let depth = 0;

  for (let i = 0; i < expr.length; i++) {
    const ch = expr[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (expr[i + 1] === "'") {
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        if (expr[i + 1] === '"') {
          i++;
        } else {
          inDouble = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")" && depth > 0) {
      depth--;
    } else if (
      depth === 0 &&
      (ch === "a" || ch === "A") &&
      (expr[i + 1] === "s" || expr[i + 1] === "S") &&
      isWordBoundary(expr[i - 1]) &&
      isWordBoundary(expr[i + 2])
    ) {
      return expr.slice(0, i).trim();
    }
  }
  return expr.trim();
}

/**
 * Rewrites top-level `SELECT c0, c1, ... FROM ...` projections to `c0 AS "__c0", c1 AS "__c1", ...`
 * when executing Drizzle `.raw()` via `stmt.all()` so duplicate column names across SQL `JOIN`s
 * (e.g. `"product_variants"."id", "products"."id"`) never collide in JS result objects,
 * while preserving exact SQLite query plans and D1 `meta.rows_read` telemetry.
 */
function aliasTopLevelSelectForRaw(query: string): AliasedRawSelect | null {
  const trimmedStart = query.trimStart();
  const selectMatch = /^select\s+(distinct\s+)?/i.exec(trimmedStart);
  if (!selectMatch) {
    return null;
  }

  const afterSelectIdx = selectMatch[0].length;
  let inSingle = false;
  let inDouble = false;
  let depth = 0;
  let fromIdx = -1;
  const commaPositions: number[] = [];

  for (let i = afterSelectIdx; i < trimmedStart.length; i++) {
    const ch = trimmedStart[i]!;
    if (inSingle) {
      if (ch === "'") {
        if (trimmedStart[i + 1] === "'") {
          i++;
        } else {
          inSingle = false;
        }
      }
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        if (trimmedStart[i + 1] === '"') {
          i++;
        } else {
          inDouble = false;
        }
      }
      continue;
    }
    if (ch === "'") {
      inSingle = true;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")" && depth > 0) {
      depth--;
    } else if (depth === 0 && ch === ",") {
      commaPositions.push(i);
    } else if (
      depth === 0 &&
      (ch === "f" || ch === "F") &&
      /^from$/i.test(trimmedStart.slice(i, i + 4)) &&
      isWordBoundary(trimmedStart[i - 1]) &&
      isWordBoundary(trimmedStart[i + 4])
    ) {
      fromIdx = i;
      break;
    }
  }

  if (fromIdx === -1) {
    return null;
  }

  const projections: string[] = [];
  let cursor = afterSelectIdx;
  for (const commaPos of commaPositions) {
    projections.push(trimmedStart.slice(cursor, commaPos).trim());
    cursor = commaPos + 1;
  }
  projections.push(trimmedStart.slice(cursor, fromIdx).trim());

  if (
    projections.length === 0 ||
    projections.some((p) => p.length === 0 || p.endsWith("*"))
  ) {
    return null;
  }

  const aliased = projections.map(
    (expr, idx) => `${stripTopLevelAsAlias(expr)} AS "__c${String(idx)}"`
  );
  const distinctPart = selectMatch[1] ?? "";
  const restFrom = trimmedStart.slice(fromIdx);

  return {
    sql: `SELECT ${distinctPart}${aliased.join(", ")} ${restFrom}`,
    columnCount: projections.length
  };
}

function wrapPreparedStatement(
  db: D1Database,
  query: string,
  boundValues: readonly unknown[],
  stmt: D1PreparedStatement,
  onMeta: D1MetaCallback
): D1PreparedStatement {
  function first<T = unknown>(colName: string): Promise<T | null>;
  function first<T = Record<string, unknown>>(): Promise<T | null>;
  async function first<T = unknown>(colName?: string): Promise<T | null> {
    const res = await stmt.all<Record<string, unknown>>();
    onMeta(res.meta);
    const row = res.results[0];
    if (!row) {
      return null;
    }
    if (colName !== undefined) {
      return (row[colName] as T | undefined) ?? null;
    }
    return row as unknown as T;
  }

  function raw<T = unknown[]>(options: {
    columnNames: true;
  }): Promise<[string[], ...T[]]>;
  function raw<T = unknown[]>(options?: {
    columnNames?: false;
  }): Promise<T[]>;
  function raw<T = unknown[]>(options?: {
    columnNames?: boolean;
  }): Promise<T[] | [string[], ...T[]]> {
    if (!options?.columnNames) {
      const aliased = aliasTopLevelSelectForRaw(query);
      if (aliased) {
        const aliasedStmt =
          boundValues.length > 0
            ? db.prepare(aliased.sql).bind(...boundValues)
            : db.prepare(aliased.sql);
        return aliasedStmt.all<Record<string, unknown>>().then((res) => {
          onMeta(res.meta);
          return res.results.map((row) => {
            const tuple = new Array<unknown>(aliased.columnCount);
            for (let i = 0; i < aliased.columnCount; i++) {
              tuple[i] = row[`__c${String(i)}`];
            }
            return tuple as unknown as T;
          });
        });
      }
    }

    return stmt.all<Record<string, unknown>>().then((res) => {
      onMeta(res.meta);
      const mapped = res.results.map(
        (row) => Object.keys(row).map((k) => row[k]) as unknown as T
      );
      if (options?.columnNames) {
        const cols =
          res.results[0] !== undefined ? Object.keys(res.results[0]) : [];
        return [cols, ...mapped] as [string[], ...T[]];
      }
      return mapped;
    });
  }

  const wrapped: D1PreparedStatement = {
    bind(...values: unknown[]): D1PreparedStatement {
      return wrapPreparedStatement(
        db,
        query,
        values,
        stmt.bind(...values),
        onMeta
      );
    },
    first,
    async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const res = await stmt.run<T>();
      onMeta(res.meta);
      return res;
    },
    async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
      const res = await stmt.all<T>();
      onMeta(res.meta);
      return res;
    },
    raw
  };
  return wrapped;
}

export function wrapTrackedD1(
  db: D1Database,
  onMeta: D1MetaCallback
): D1Database {
  return {
    prepare(query: string): D1PreparedStatement {
      return wrapPreparedStatement(db, query, [], db.prepare(query), onMeta);
    },
    async batch<T = unknown>(
      statements: D1PreparedStatement[]
    ): Promise<D1Result<T>[]> {
      const results = await db.batch<T>(statements);
      for (const r of results) {
        onMeta(r.meta);
      }
      return results;
    },
    exec(query: string): Promise<D1ExecResult> {
      return db.exec(query);
    },
    withSession(constraintOrBookmark?: string): D1DatabaseSession {
      return db.withSession(constraintOrBookmark);
    },
    dump(): Promise<ArrayBuffer> {
      return db.dump();
    }
  };
}

export function createCoreDb(
  env: Pick<WorkerBindings, "DB_CORE">,
  onMeta?: D1MetaCallback
): CoreDb {
  const client = onMeta ? wrapTrackedD1(env.DB_CORE, onMeta) : env.DB_CORE;
  return drizzle(client, { schema: coreSchema });
}

export function createRequestCoreDb(c: Context<AppEnv>): CoreDb {
  return createCoreDb(c.env, (meta) => recordCoreD1Telemetry(c, meta));
}
