import type { NotificationChannelKind } from "../../db/schema-ops";

export type NotificationFetchFn = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

let notificationFetchOverride: NotificationFetchFn | null = null;

/** Test-only hook to simulate healthy dispatch or timeouts/outages inside workerd. */
export function setNotificationFetchOverride(
  fn: NotificationFetchFn | null
): void {
  notificationFetchOverride = fn;
}

export function getNotificationFetch(): NotificationFetchFn {
  return notificationFetchOverride ?? ((url, init) => fetch(url, init));
}

export interface DecryptedOutboxNotification {
  readonly id: string;
  readonly channel: NotificationChannelKind;
  readonly templateCode: string;
  readonly recipient: string;
  readonly payload: Record<string, unknown>;
  readonly dedupeKey: string;
}

export interface NotificationPort {
  readonly channel: NotificationChannelKind;
  send(msg: DecryptedOutboxNotification, signal: AbortSignal): Promise<void>;
}
