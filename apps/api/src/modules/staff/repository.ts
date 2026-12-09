import { eq } from "drizzle-orm";
import type { CoreDb } from "../../db/core-client";
import { staffUsers } from "../../db/schema-core";

export type StaffUserRow = typeof staffUsers.$inferSelect;

export async function findStaffByEmail(
  db: CoreDb,
  normalizedEmail: string
): Promise<StaffUserRow | undefined> {
  const rows = await db
    .select()
    .from(staffUsers)
    .where(eq(staffUsers.email, normalizedEmail))
    .limit(1);
  return rows[0];
}

export async function findStaffById(
  db: CoreDb,
  staffId: string
): Promise<StaffUserRow | undefined> {
  const rows = await db
    .select()
    .from(staffUsers)
    .where(eq(staffUsers.id, staffId))
    .limit(1);
  return rows[0];
}

export async function updateStaffStepUpTimestamp(
  db: CoreDb,
  staffId: string,
  nowMs: number
): Promise<void> {
  await db
    .update(staffUsers)
    .set({ lastStepUpAuthMs: nowMs, updatedAtMs: nowMs })
    .where(eq(staffUsers.id, staffId));
}
