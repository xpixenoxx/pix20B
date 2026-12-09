import { applyD1Migrations } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { D1Migration } from "@cloudflare/vitest-plugin";
import type { WorkerBindings } from "../src/bindings";

export interface TestEnvBindings extends WorkerBindings {
  TEST_CORE_MIGRATIONS: D1Migration[];
  TEST_OPS_MIGRATIONS: D1Migration[];
  TEST_SEED_CORE_SQL: string;
  TEST_SEED_OPS_SQL: string;
}

const testEnv = env as unknown as TestEnvBindings;

await applyD1Migrations(testEnv.DB_CORE, testEnv.TEST_CORE_MIGRATIONS);
await applyD1Migrations(testEnv.DB_OPS_AUDIT, testEnv.TEST_OPS_MIGRATIONS);
