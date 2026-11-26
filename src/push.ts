import { type PushSubscription, sendNotification } from "web-push";
import type { Config } from "./config.ts";
import type { Store } from "./db/store.ts";
import { logError } from "./log.ts";
import type { ConversationKind, PushPayload, UiEvent } from "./shared/protocol.ts";

type Subscription = PushSubscription;
export type SendFn = (subscription: Subscription, payload: string) => Promise<unknown>;

const clip = (text: string, n: number) => (text.length > n ? `${text.slice(0, n - 1)}…` : text);

export class PushService {
  private send: SendFn;

  constructor(
    private cfg: Pick<Config, "vapid">,
    private store: Store,
    send?: SendFn,
  ) {
    this.send =
      send ??
      ((sub, payload) =>
        sendNotification(sub, payload, {
          vapidDetails: {
            subject: cfg.vapid.subject,
            publicKey: cfg.vapid.publicKey,
            privateKey: cfg.vapid.privateKey,
          },
          TTL: 60 * 60,
        }));
  }

  get publicKey(): string | null {
    return this.cfg.vapid.publicKey || null;
  }

  /** Builds the payload for an event, or null when the event never triggers a notification. */
  payloadFor(conversationId: string, conversationTitle: string, event: UiEvent, kind: ConversationKind = "chat"): PushPayload | null {
    if (event.kind === "bot_report") {
      return {
        title: clip(`${conversationTitle}: ${event.report.title}`, 80),
        body: clip(event.report.body.replace(/\s+/g, " ").trim() || event.report.title, 160),
        conversationId,
        tag: `report:${event.report.id}`,
        url: `/?c=${conversationId}`,
      };
    }
    // A routine run reports through notify. Only a failed run notifies on its own.
    if (kind === "run" && event.kind === "turn_result" && event.ok) return null;
    if (event.kind === "approval_request") {
      return {
        title: "Approval needed",
        body: clip(`${event.approval.tool}: ${event.approval.title}`, 120),
        conversationId,
        tag: `approval:${event.approval.id}`,
        url: `/?c=${conversationId}`,
      };
    }
    if (event.kind === "turn_result") {
      return {
        title: event.ok ? "Reply ready" : kind === "run" ? "Routine run failed" : "Turn ended with an error",
        body: clip(conversationTitle, 120),
        conversationId,
        tag: `turn:${conversationId}`,
        url: `/?c=${conversationId}`,
      };
    }
    return null;
  }

  /** Sends a notification unless a browser is already watching the conversation. */
  async notify(
    conversationId: string,
    conversationTitle: string,
    event: UiEvent,
    hasSubscribers: boolean,
    kind: ConversationKind = "chat",
  ): Promise<number> {
    if (hasSubscribers) return 0;
    const payload = this.payloadFor(conversationId, conversationTitle, event, kind);
    if (!payload) return 0;
    const body = JSON.stringify(payload);
    let sent = 0;
    for (const { endpoint, subscription } of this.store.listPushSubscriptions()) {
      try {
        await this.send(subscription as Subscription, body);
        sent += 1;
      } catch (err) {
        const status = (err as { statusCode?: number }).statusCode;
        if (status === 404 || status === 410) this.store.deletePushSubscription(endpoint);
        else logError("Push send failed", err);
      }
    }
    return sent;
  }
}
