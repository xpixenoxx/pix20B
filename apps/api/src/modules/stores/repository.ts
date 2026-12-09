import { and, asc, eq } from "drizzle-orm";
import type { CoreDb } from "../../db/core-client";
import { posTerminals, stores } from "../../db/schema-core";

export type StoreRow = typeof stores.$inferSelect;
export type PosTerminalRow = typeof posTerminals.$inferSelect;

export async function listAllStores(db: CoreDb): Promise<StoreRow[]> {
  return db.select().from(stores).orderBy(asc(stores.code));
}

export async function findStoreById(
  db: CoreDb,
  storeId: string
): Promise<StoreRow | undefined> {
  const rows = await db
    .select()
    .from(stores)
    .where(eq(stores.id, storeId))
    .limit(1);
  return rows[0];
}

export async function findStoreByCode(
  db: CoreDb,
  code: string
): Promise<StoreRow | undefined> {
  const rows = await db
    .select()
    .from(stores)
    .where(eq(stores.code, code))
    .limit(1);
  return rows[0];
}

export async function insertStore(
  db: CoreDb,
  values: typeof stores.$inferInsert
): Promise<void> {
  await db.insert(stores).values(values);
}

export async function findTerminalByStoreAndCode(
  db: CoreDb,
  storeId: string,
  terminalCode: string
): Promise<PosTerminalRow | undefined> {
  const rows = await db
    .select()
    .from(posTerminals)
    .where(
      and(
        eq(posTerminals.storeId, storeId),
        eq(posTerminals.terminalCode, terminalCode)
      )
    )
    .limit(1);
  return rows[0];
}

export async function findTerminalById(
  db: CoreDb,
  terminalId: string
): Promise<PosTerminalRow | undefined> {
  const rows = await db
    .select()
    .from(posTerminals)
    .where(eq(posTerminals.id, terminalId))
    .limit(1);
  return rows[0];
}
