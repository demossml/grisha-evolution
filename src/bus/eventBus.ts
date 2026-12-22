import type { Event } from "../collector/eventModels.js";
import { logger } from "../app/logger.js";

export type Handler = (event: Event) => Promise<void> | void;

export class EventBus {
  private handlers: Handler[] = [];

  subscribe(handler: Handler): void {
    this.handlers.push(handler);
  }

  unsubscribe(handler: Handler): void {
    this.handlers = this.handlers.filter((h) => h !== handler);
  }

  async publish(event: Event): Promise<void> {
    for (const h of this.handlers) {
      try {
        await h(event);
      } catch (err) {
        logger.error({
          msg: "event_bus.handler_failed",
          error: String(err),
          event_id: event.event_id,
        });
      }
    }
  }
}
