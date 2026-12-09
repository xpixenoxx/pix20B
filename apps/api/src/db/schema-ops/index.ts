import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text
} from "drizzle-orm/sqlite-core";

export type AuditActorType = "STAFF" | "SYSTEM" | "TERMINAL";
export type IdempotencyStatus = "IN_PROGRESS" | "COMPLETED";
export type WebhookProcessedStatus =
  | "PROCESSED"
  | "DUPLICATE_IGNORED"
  | "FAILED";
export type NotificationChannelKind = "EMAIL" | "SMS_DLT" | "WHATSAPP";
export type NotificationOutboxStatus =
  | "PENDING"
  | "SENT"
  | "RETRY_SCHEDULED"
  | "DEAD_LETTER";
export type RateFeedAnomalyKind =
  | "BELOW_COST_FLOOR"
  | "MAX_STEP_EXCEEDED"
  | "FEED_DIVERGENCE"
  | "UPSTREAM_TIMEOUT"
  | "SCHEMA_INVALID";
export type SecurityEventKind =
  | "ACTOR_MISMATCH"
  | "REFRESH_TOKEN_REUSE"
  | "BRUTE_FORCE_LOCKOUT"
  | "WEBHOOK_HMAC_INVALID"
  | "WEBHOOK_REPLAY_REJECTED"
  | "STEP_UP_REQUIRED"
  | "INTEGRITY_AUDIT_ALERT";
export type SecuritySeverity = "WARN" | "HIGH" | "CRITICAL";
export type SystemFlagKey =
  | "CHECKOUT_ENABLED"
  | "COD_GLOBAL_ENABLED"
  | "MAINTENANCE_MODE"
  | "MAINTENANCE_BANNER";

export const auditLogs = sqliteTable(
  "audit_logs",
  {
    seq: integer("seq").primaryKey({ autoIncrement: true }),
    id: text("id").notNull().unique(),
    fiscalYear: text("fiscal_year").notNull(),
    actorType: text("actor_type").$type<AuditActorType>().notNull(),
    actorId: text("actor_id").notNull(),
    action: text("action").notNull(),
    entityType: text("entity_type").notNull(),
    entityId: text("entity_id").notNull(),
    beforeJson: text("before_json"),
    afterJson: text("after_json"),
    requestId: text("request_id").notNull(),
    prevHash: text("prev_hash").notNull(),
    entryHash: text("entry_hash").notNull().unique(),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [
    index("idx_audit_logs_entity").on(t.entityType, t.entityId, t.seq),
    index("idx_audit_logs_fy_seq").on(t.fiscalYear, t.seq)
  ]
);

export const idempotencyKeys = sqliteTable(
  "idempotency_keys",
  {
    actorScope: text("actor_scope").notNull(),
    key: text("key").notNull(),
    route: text("route").notNull(),
    requestHash: text("request_hash").notNull(),
    responseStatus: integer("response_status"),
    responseBodyJson: text("response_body_json"),
    status: text("status").$type<IdempotencyStatus>().notNull(),
    expiresAtMs: integer("expires_at_ms").notNull(),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [
    primaryKey({ columns: [t.actorScope, t.key] }),
    index("idx_idempotency_expires").on(t.expiresAtMs)
  ]
);

export const paymentWebhookEvents = sqliteTable(
  "payment_webhook_events",
  {
    cfEventId: text("cf_event_id").primaryKey(),
    eventType: text("event_type").notNull(),
    cfOrderId: text("cf_order_id").notNull(),
    signatureVerified: integer("signature_verified").notNull(),
    payloadSha256: text("payload_sha256").notNull(),
    processedStatus: text("processed_status")
      .$type<WebhookProcessedStatus>()
      .notNull(),
    receivedAtMs: integer("received_at_ms").notNull()
  },
  (t) => [index("idx_webhook_events_order").on(t.cfOrderId, t.receivedAtMs)]
);

export const notificationOutbox = sqliteTable(
  "notification_outbox",
  {
    id: text("id").primaryKey(),
    channel: text("channel").$type<NotificationChannelKind>().notNull(),
    templateCode: text("template_code").notNull(),
    recipientEnc: text("recipient_enc").notNull(),
    payloadJsonEnc: text("payload_json_enc").notNull(),
    dedupeKey: text("dedupe_key").notNull().unique(),
    status: text("status").$type<NotificationOutboxStatus>().notNull(),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAtMs: integer("next_attempt_at_ms").notNull(),
    lastError: text("last_error"),
    sentAtMs: integer("sent_at_ms"),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [index("idx_outbox_dispatch").on(t.status, t.nextAttemptAtMs)]
);

export const rateFeedAnomalies = sqliteTable(
  "rate_feed_anomalies",
  {
    id: text("id").primaryKey(),
    feedSource: text("feed_source").notNull(),
    anomalyKind: text("anomaly_kind").$type<RateFeedAnomalyKind>().notNull(),
    observed999PaisePerGram: integer("observed_999_paise_per_gram"),
    reference999PaisePerGram: integer("reference_999_paise_per_gram"),
    deviationBps: integer("deviation_bps"),
    detailsJson: text("details_json").notNull(),
    quarantinedForAdmin: integer("quarantined_for_admin").notNull().default(1),
    resolvedByStaffId: text("resolved_by_staff_id"),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [
    index("idx_rate_anomalies_created").on(t.quarantinedForAdmin, t.createdAtMs)
  ]
);

export const securityEvents = sqliteTable(
  "security_events",
  {
    id: text("id").primaryKey(),
    eventKind: text("event_kind").$type<SecurityEventKind>().notNull(),
    severity: text("severity").$type<SecuritySeverity>().notNull(),
    actorId: text("actor_id"),
    ipHash: text("ip_hash"),
    route: text("route"),
    requestId: text("request_id").notNull(),
    detailsJson: text("details_json").notNull(),
    createdAtMs: integer("created_at_ms").notNull()
  },
  (t) => [index("idx_security_events_created").on(t.severity, t.createdAtMs)]
);

export const systemFlags = sqliteTable("system_flags", {
  flagKey: text("flag_key").$type<SystemFlagKey>().primaryKey(),
  flagValueJson: text("flag_value_json").notNull(),
  updatedByStaffId: text("updated_by_staff_id"),
  updatedAtMs: integer("updated_at_ms").notNull()
});
