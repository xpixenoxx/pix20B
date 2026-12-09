import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import type { WorkerBindings } from "../bindings";
import * as opsSchema from "./schema-ops";

export type OpsDb = DrizzleD1Database<typeof opsSchema>;

export function createOpsDb(env: Pick<WorkerBindings, "DB_OPS_AUDIT">): OpsDb {
  return drizzle(env.DB_OPS_AUDIT, { schema: opsSchema });
}
