import type { TestEnvBindings } from "./apply-migrations";

function splitSeedSqlStatements(rawSql: string): string[] {
  const withoutLineComments = rawSql
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");

  return withoutLineComments
    .split(/;[ \t]*(?:\r?\n|$)/)
    .map((stmt) => stmt.trim())
    .filter((stmt) => stmt.length > 0);
}

export async function applyDeterministicSeeds(
  testEnv: TestEnvBindings
): Promise<void> {
  const coreStatements = splitSeedSqlStatements(testEnv.TEST_SEED_CORE_SQL).map(
    (sqlText) => testEnv.DB_CORE.prepare(sqlText)
  );
  const opsStatements = splitSeedSqlStatements(testEnv.TEST_SEED_OPS_SQL).map(
    (sqlText) => testEnv.DB_OPS_AUDIT.prepare(sqlText)
  );

  await testEnv.DB_CORE.batch(coreStatements);
  await testEnv.DB_OPS_AUDIT.batch(opsStatements);
}
