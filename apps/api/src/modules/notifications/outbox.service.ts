import type { WorkerBindings } from "../../bindings";
import type {
  NotificationChannelKind,
  NotificationOutboxStatus
} from "../../db/schema-ops";
import { IndiaWhatsAppSmsAdapter } from "../../integrations/notifications/india-whatsapp-sms.adapter";
import type {
  DecryptedOutboxNotification,
  NotificationPort
} from "../../integrations/notifications/port";
import { ResendEmailAdapter } from "../../integrations/notifications/resend-email.adapter";
import {
  decryptPii,
  encryptPii,
  loadKeyring,
  redactSensitiveText
} from "../../lib/crypto-keyring";

const DISPATCH_TIMEOUT_MS = 4_000;
const MAX_ATTEMPTS = 5;
const BACKOFF_MS = [
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000
] as const;

export interface OutboxEnqueueInput {
  readonly channel: NotificationChannelKind;
  readonly templateCode: string;
  readonly recipient: string;
  readonly payload: Record<string, unknown>;
  readonly dedupeKey: string;
}

interface OutboxRow {
  readonly id: string;
  readonly channel: NotificationChannelKind;
  readonly template_code: string;
  readonly recipient_enc: string;
  readonly payload_json_enc: string;
  readonly dedupe_key: string;
  readonly status: NotificationOutboxStatus;
  readonly attempt_count: number;
}

function adapterForChannel(
  channel: NotificationChannelKind,
  env: WorkerBindings
): NotificationPort {
  if (channel === "EMAIL") {
    return new ResendEmailAdapter(env);
  }
  return new IndiaWhatsAppSmsAdapter(channel, env);
}

/**
 * Enqueues `kid`-encrypted notifications into `DB_OPS_AUDIT.notification_outbox`
 * with `ON CONFLICT(dedupe_key) DO NOTHING` idempotency.
 */
export async function enqueueNotifications(
  env: Pick<WorkerBindings, "DB_OPS_AUDIT" | "KEYRING_JSON">,
  items: readonly OutboxEnqueueInput[],
  nowMs = Date.now()
): Promise<string[]> {
  if (items.length === 0) {
    return [];
  }
  const keyring = await loadKeyring(env.KEYRING_JSON);
  const statements: D1PreparedStatement[] = [];
  const candidateIds: string[] = [];

  for (const item of items) {
    const outboxId = `ntf_${crypto.randomUUID()}`;
    candidateIds.push(outboxId);
    const [recipientEnc, payloadJsonEnc] = await Promise.all([
      encryptPii(keyring, item.recipient, `outbox:${outboxId}:recipient`),
      encryptPii(
        keyring,
        JSON.stringify(item.payload),
        `outbox:${outboxId}:payload`
      )
    ]);

    statements.push(
      env.DB_OPS_AUDIT.prepare(
        `INSERT INTO notification_outbox (
          id, channel, template_code, recipient_enc, payload_json_enc,
          dedupe_key, status, attempt_count, next_attempt_at_ms, last_error, sent_at_ms, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, NULL, NULL, ?)
        ON CONFLICT(dedupe_key) DO NOTHING`
      ).bind(
        outboxId,
        item.channel,
        item.templateCode,
        recipientEnc,
        payloadJsonEnc,
        item.dedupeKey,
        nowMs,
        nowMs
      )
    );
  }

  const results = await env.DB_OPS_AUDIT.batch(statements);
  return candidateIds.filter((_, idx) => results[idx]?.meta.changes === 1);
}

export async function dispatchOutboxMessage(
  env: WorkerBindings,
  outboxId: string,
  nowMs = Date.now()
): Promise<"SENT" | "RETRY_SCHEDULED" | "DEAD_LETTER" | "SKIPPED"> {
  const row = await env.DB_OPS_AUDIT.prepare(
    `SELECT id, channel, template_code, recipient_enc, payload_json_enc, dedupe_key, status, attempt_count
     FROM notification_outbox
     WHERE id = ?
     LIMIT 1`
  )
    .bind(outboxId)
    .first<OutboxRow>();

  if (!row || (row.status !== "PENDING" && row.status !== "RETRY_SCHEDULED")) {
    return "SKIPPED";
  }

  // Atomic 60s lease claim prevents concurrent waitUntil + cron ticks sending duplicates.
  const leaseClaim = await env.DB_OPS_AUDIT.prepare(
    `UPDATE notification_outbox
     SET next_attempt_at_ms = ?
     WHERE id = ?
       AND status IN ('PENDING', 'RETRY_SCHEDULED')
       AND next_attempt_at_ms <= ?`
  )
    .bind(nowMs + 60_000, row.id, nowMs)
    .run();

  if (leaseClaim.meta.changes === 0) {
    return "SKIPPED";
  }

  try {
    const keyring = await loadKeyring(env.KEYRING_JSON);
    const [recipient, payloadRaw] = await Promise.all([
      decryptPii(keyring, row.recipient_enc, `outbox:${row.id}:recipient`),
      decryptPii(keyring, row.payload_json_enc, `outbox:${row.id}:payload`)
    ]);
    const payload = JSON.parse(payloadRaw) as Record<string, unknown>;
    const msg: DecryptedOutboxNotification = {
      id: row.id,
      channel: row.channel,
      templateCode: row.template_code,
      recipient,
      payload,
      dedupeKey: row.dedupe_key
    };

    const adapter = adapterForChannel(row.channel, env);
    await adapter.send(msg, AbortSignal.timeout(DISPATCH_TIMEOUT_MS));

    await env.DB_OPS_AUDIT.prepare(
      `UPDATE notification_outbox
       SET status = 'SENT', attempt_count = attempt_count + 1, sent_at_ms = ?, last_error = NULL
       WHERE id = ? AND status IN ('PENDING', 'RETRY_SCHEDULED')`
    )
      .bind(nowMs, row.id)
      .run();

    return "SENT";
  } catch (err) {
    const nextAttempts = row.attempt_count + 1;
    const isDeadLetter = nextAttempts >= MAX_ATTEMPTS;
    const nextStatus: NotificationOutboxStatus = isDeadLetter
      ? "DEAD_LETTER"
      : "RETRY_SCHEDULED";
    const delayMs =
      BACKOFF_MS[Math.min(nextAttempts - 1, BACKOFF_MS.length - 1)] ??
      60 * 60 * 1000;
    const rawMsg = err instanceof Error ? err.message : "Dispatch failed";
    const safeError = redactSensitiveText(rawMsg).slice(0, 240);

    await env.DB_OPS_AUDIT.prepare(
      `UPDATE notification_outbox
       SET status = ?, attempt_count = ?, next_attempt_at_ms = ?, last_error = ?
       WHERE id = ? AND status IN ('PENDING', 'RETRY_SCHEDULED')`
    )
      .bind(nextStatus, nextAttempts, nowMs + delayMs, safeError, row.id)
      .run();

    return nextStatus;
  }
}

export async function dispatchOutboxIdsBestEffort(
  env: WorkerBindings,
  outboxIds: readonly string[],
  nowMs = Date.now()
): Promise<void> {
  for (const id of outboxIds) {
    await dispatchOutboxMessage(env, id, nowMs);
  }
}

/**
 * Bounded `LIMIT 25` cron worker polling due `PENDING` / `RETRY_SCHEDULED` outbox rows
 * via covering index `idx_outbox_dispatch (status, next_attempt_at_ms ASC)`.
 */
export async function processDueOutboxBatch(
  env: WorkerBindings,
  nowMs = Date.now(),
  limit = 25
): Promise<{
  attempted: number;
  sent: number;
  retryScheduled: number;
  deadLettered: number;
}> {
  const safeLimit = Math.max(1, Math.min(25, Math.trunc(limit)));
  const dueRows = await env.DB_OPS_AUDIT.prepare(
    `SELECT id FROM notification_outbox
     WHERE status IN ('PENDING', 'RETRY_SCHEDULED') AND next_attempt_at_ms <= ?
     ORDER BY next_attempt_at_ms ASC
     LIMIT ?`
  )
    .bind(nowMs, safeLimit)
    .all<{ id: string }>();

  let sent = 0;
  let retryScheduled = 0;
  let deadLettered = 0;

  for (const row of dueRows.results) {
    const outcome = await dispatchOutboxMessage(env, row.id, nowMs);
    if (outcome === "SENT") sent++;
    else if (outcome === "RETRY_SCHEDULED") retryScheduled++;
    else if (outcome === "DEAD_LETTER") deadLettered++;
  }

  return {
    attempted: dueRows.results.length,
    sent,
    retryScheduled,
    deadLettered
  };
}
