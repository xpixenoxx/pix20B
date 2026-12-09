import {
  index,
  integer,
  sqliteTable,
  text,
  uniqueIndex
} from "drizzle-orm/sqlite-core";

export type StaffRole =
  | "OWNER"
  | "ADMIN"
  | "CATALOGUE_MANAGER"
  | "STORE_MANAGER"
  | "CASHIER"
  | "DISPATCH_STAFF"
  | "AUDITOR";

export type RefreshActorType = "CUSTOMER" | "STAFF";
export type TerminalStatus = "PENDING_PAIRING" | "ACTIVE" | "RETIRED";
export type PosShiftStatus = "OPEN" | "CLOSED";
export type CashMovementKind =
  | "OPENING_FLOAT"
  | "CASH_SALE"
  | "CASH_REFUND"
  | "PAID_IN"
  | "PAID_OUT"
  | "CLOSING_COUNT";

export const stores = sqliteTable("stores", {
  id: text("id").primaryKey(),
  code: text("code").notNull().unique(),
  name: text("name").notNull(),
  gstin: text("gstin").notNull(),
  stateCode: text("state_code").notNull(),
  pincode: text("pincode").notNull(),
  addressJson: text("address_json").notNull(),
  isOnlineWarehouse: integer("is_online_warehouse").notNull().default(0),
  isPosEnabled: integer("is_pos_enabled").notNull().default(1),
  isActive: integer("is_active").notNull().default(1),
  createdAtMs: integer("created_at_ms").notNull(),
  updatedAtMs: integer("updated_at_ms").notNull()
});

export const staffUsers = sqliteTable("staff_users", {
  id: text("id").primaryKey(),
  email: text("email").notNull().unique(),
  fullName: text("full_name").notNull(),
  role: text("role").$type<StaffRole>().notNull(),
  passwordHash: text("password_hash").notNull(),
  assignedStoreId: text("assigned_store_id").references(() => stores.id),
  isActive: integer("is_active").notNull().default(1),
  lastStepUpAuthMs: integer("last_step_up_auth_ms"),
  createdAtMs: integer("created_at_ms").notNull(),
  updatedAtMs: integer("updated_at_ms").notNull()
});

export const authRefreshSessions = sqliteTable(
  "auth_refresh_sessions",
  {
    id: text("id").primaryKey(),
    familyId: text("family_id").notNull(),
    actorType: text("actor_type").$type<RefreshActorType>().notNull(),
    actorId: text("actor_id").notNull(),
    tokenHash: text("token_hash").notNull().unique(),
    replacedById: text("replaced_by_id"),
    isRevoked: integer("is_revoked").notNull().default(0),
    revokedReason: text("revoked_reason"),
    expiresAtMs: integer("expires_at_ms").notNull(),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [
    index("idx_refresh_sessions_family").on(t.familyId),
    index("idx_refresh_sessions_actor").on(t.actorType, t.actorId)
  ]
);

export const posTerminals = sqliteTable(
  "pos_terminals",
  {
    id: text("id").primaryKey(),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id),
    terminalCode: text("terminal_code").notNull(),
    fingerprintHash: text("fingerprint_hash"),
    pairingCodeHash: text("pairing_code_hash"),
    pairingExpiresAtMs: integer("pairing_expires_at_ms"),
    status: text("status").$type<TerminalStatus>().notNull(),
    pairedAtMs: integer("paired_at_ms"),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [
    uniqueIndex("idx_pos_terminals_store_code").on(t.storeId, t.terminalCode)
  ]
);

export const posShifts = sqliteTable(
  "pos_shifts",
  {
    id: text("id").primaryKey(),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id),
    terminalId: text("terminal_id")
      .notNull()
      .references(() => posTerminals.id),
    openedByStaffId: text("opened_by_staff_id")
      .notNull()
      .references(() => staffUsers.id),
    closedByStaffId: text("closed_by_staff_id").references(() => staffUsers.id),
    status: text("status").$type<PosShiftStatus>().notNull(),
    openingFloatPaise: integer("opening_float_paise").notNull(),
    expectedClosingCashPaise: integer("expected_closing_cash_paise").notNull(),
    countedClosingCashPaise: integer("counted_closing_cash_paise"),
    variancePaise: integer("variance_paise"),
    notes: text("notes"),
    openedAtMs: integer("opened_at_ms").notNull(),
    closedAtMs: integer("closed_at_ms")
  },
  (t) => [
    index("idx_pos_shifts_terminal_status").on(
      t.terminalId,
      t.status,
      t.openedAtMs
    )
  ]
);

export const cashDrawerMovements = sqliteTable(
  "cash_drawer_movements",
  {
    id: text("id").primaryKey(),
    shiftId: text("shift_id")
      .notNull()
      .references(() => posShifts.id),
    storeId: text("store_id")
      .notNull()
      .references(() => stores.id),
    kind: text("kind").$type<CashMovementKind>().notNull(),
    amountPaise: integer("amount_paise").notNull(),
    referenceId: text("reference_id"),
    staffId: text("staff_id")
      .notNull()
      .references(() => staffUsers.id),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [index("idx_cash_movements_shift").on(t.shiftId, t.createdAtMs)]
);
