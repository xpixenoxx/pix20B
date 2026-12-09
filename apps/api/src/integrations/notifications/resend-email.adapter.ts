import type { WorkerBindings } from "../../bindings";
import {
  getNotificationFetch,
  type DecryptedOutboxNotification,
  type NotificationPort
} from "./port";

export class ResendEmailAdapter implements NotificationPort {
  public readonly channel = "EMAIL" as const;
  private readonly apiKey: string | undefined;
  private readonly fromEmail: string;

  constructor(
    env: Pick<WorkerBindings, "RESEND_API_KEY" | "RESEND_FROM_EMAIL">
  ) {
    this.apiKey = env.RESEND_API_KEY;
    this.fromEmail = env.RESEND_FROM_EMAIL ?? "orders@silverstore.in";
  }

  public async send(
    msg: DecryptedOutboxNotification,
    signal: AbortSignal
  ): Promise<void> {
    if (!this.apiKey) {
      return;
    }
    const httpFetch = getNotificationFetch();
    const subject =
      typeof msg.payload["subject"] === "string"
        ? msg.payload["subject"]
        : `Silver Store Update: ${msg.templateCode}`;

    const res = await httpFetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${this.apiKey}`
      },
      body: JSON.stringify({
        from: this.fromEmail,
        to: [msg.recipient],
        subject,
        html: `<p>${msg.templateCode}</p><pre>${JSON.stringify(msg.payload)}</pre>`
      }),
      signal
    });

    if (!res.ok) {
      throw new Error(`Resend HTTP ${String(res.status)}`);
    }
  }
}
