import type { StaffProfile } from "@silver/api-contracts";
import type { StaffUserRow } from "./repository";

const STEP_UP_WINDOW_MS = 5 * 60 * 1000;

export function mapStaffProfile(
  row: StaffUserRow,
  nowMs = Date.now()
): StaffProfile {
  const stepUpValidUntilMs =
    row.lastStepUpAuthMs !== null &&
    row.lastStepUpAuthMs + STEP_UP_WINDOW_MS > nowMs
      ? row.lastStepUpAuthMs + STEP_UP_WINDOW_MS
      : null;

  return {
    id: row.id,
    email: row.email,
    fullName: row.fullName,
    role: row.role,
    assignedStoreId: row.assignedStoreId,
    stepUpValidUntil:
      stepUpValidUntilMs !== null
        ? new Date(stepUpValidUntilMs).toISOString()
        : null
  };
}
