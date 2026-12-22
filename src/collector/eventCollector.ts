import { EventValidator } from "./eventValidator.js";
import { EventNormalizer } from "./eventNormalizer.js";
import type { Event } from "./eventModels.js";
import { logger } from "../app/logger.js";

export type EventHandler = (event: Event) => Promise<void>;

export class EventCollector {
  private readonly validator = new EventValidator();
  private readonly normalizer = new EventNormalizer();
  private readonly queue: Event[] = [];
  private readonly maxQueueSize: number;
  private readonly onEvent: EventHandler | null;
  private running = false;
  private workerPromise: Promise<void> | null = null;
  private wake: (() => void) | null = null;

  received = 0;
  dropped = 0;
  invalid = 0;
  handlerErrors = 0;

  constructor(opts: { onEvent?: EventHandler; maxQueueSize?: number } = {}) {
    this.onEvent = opts.onEvent ?? null;
    this.maxQueueSize = opts.maxQueueSize ?? 10_000;
  }

  get stats() {
    return {
      received: this.received,
      dropped: this.dropped,
      invalid: this.invalid,
      queued: this.queue.length,
      handler_errors: this.handlerErrors,
    };
  }

  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.workerPromise = this.worker();
    logger.info({ msg: "event_collector.started" });
  }

  async stop(drainTimeoutMs = 5000): Promise<void> {
    this.running = false;
    this.wake?.();
    if (this.workerPromise) {
      const timeout = new Promise<void>((r) => setTimeout(r, drainTimeoutMs));
      await Promise.race([this.workerPromise, timeout]);
      this.workerPromise = null;
    }
    logger.info({ msg: "event_collector.stopped", stats: this.stats });
  }

  /** Non-blocking ingest. Returns true if accepted. */
  ingest(raw: Record<string, unknown>): boolean {
    if (!this.running) {
      this.dropped += 1;
      return false;
    }
    const v = this.validator.validate(raw);
    if (!v.ok) {
      this.invalid += 1;
      logger.warn({ msg: "event_collector.invalid", error: v.error, raw_keys: Object.keys(raw) });
      return false;
    }
    let event: Event;
    try {
      event = this.normalizer.normalize(raw);
    } catch (err) {
      this.invalid += 1;
      logger.warn({ msg: "event_collector.normalize_failed", error: String(err) });
      return false;
    }
    if (this.queue.length >= this.maxQueueSize) {
      this.dropped += 1;
      logger.error({ msg: "event_collector.queue_full", dropped: this.dropped });
      return false;
    }
    this.queue.push(event);
    this.received += 1;
    this.wake?.();
    return true;
  }

  private waitForItem(): Promise<void> {
    if (this.queue.length > 0 || !this.running) return Promise.resolve();
    return new Promise((resolve) => {
      this.wake = () => {
        this.wake = null;
        resolve();
      };
    });
  }

  private async worker(): Promise<void> {
    while (this.running || this.queue.length > 0) {
      if (this.queue.length === 0) {
        await this.waitForItem();
        if (!this.running && this.queue.length === 0) break;
        continue;
      }
      const event = this.queue.shift()!;
      try {
        if (this.onEvent) await this.onEvent(event);
      } catch (err) {
        this.handlerErrors += 1;
        logger.error({
          msg: "event_collector.handler_error",
          error: String(err),
          event_id: event.event_id,
        });
      }
    }
  }
}
