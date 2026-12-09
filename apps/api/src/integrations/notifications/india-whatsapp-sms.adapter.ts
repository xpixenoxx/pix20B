import type { WorkerBindings } from "../../bindings";
import {
  getNotificationFetch,
  type DecryptedOutboxNotification,
  type NotificationPort
} from "./port";

export class IndiaWhatsAppSmsAdapter implements NotificationPort {
  public readonly channel: "SMS_DLT" | "WHATSAPP";
  private readonly apiUrl: string | undefined;
  private readonly apiKey: string | undefined;
  private readonly dltEntityId: string | undefined;

  constructor(
    channel: "SMS_DLT" | "WHATSAPP",
    env: Pick<
      WorkerBindings,
      "INDIA_NOTIFY_API_URL" | "INDIA_NOTIFY_API_KEY" | "INDIA_DLT_ENTITY_ID"
    >
  ) {
    this.channel = channel;
    this.apiUrl = env.INDIA_NOTIFY_API_URL;
    this.apiKey = env.INDIA_NOTIFY_API_KEY;
    this.dltEntityId = env.INDIA_DLT_ENTITY_ID;
  }

  public async send(
    msg: DecryptedOutboxNotification,
    signal: AbortSignal
  ): Promise<void> {
    if (!this.apiUrl || !this.apiKey) {
      return;
    }
    const httpFetch = getNotificationFetch();
    const res = await httpFetch(this.apiUrl, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`
      },
      body: JSON.stringify({
        channel: this.channel,
        to: msg.recipient,
        templateCode: msg.templateCode,
        ...(this.channel === "SMS_DLT" && this.dltEntityId
          ? { dltEntityId: this.dltEntityId }
          : {}),
        variables: msg.payload
      }),
      signal
    });

    if (!res.ok) {
      throw new Error(`${this.channel} provider HTTP ${String(res.status)}`);
    }
  }
}
