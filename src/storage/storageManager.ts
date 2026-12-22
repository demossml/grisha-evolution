import { logger } from "../app/logger.js";
import type { Database } from "./database.js";

export interface StorageManagerOptions {
  maxBytes: number;
  softBytes: number;
  hardBytes: number;
  reserveBytes: number;
  ordinaryRetentionDays: number;
  checkIntervalMs: number;
  maintenanceIntervalMs: number;
}

export interface StorageStatus {
  db_bytes: number;
  max_bytes: number;
  soft_bytes: number;
  hard_bytes: number;
  reserve_bytes: number;
  usable_bytes: number;
  events_count: number;
  oldest_event_at: string | null;
  last_prune_at: string | null;
  pruned_events: number;
  alert: string | null;
  full: boolean;
}

export class StorageManager {
  private lastPruneAt: string | null = null;
  private prunedEvents = 0;
  private full = false;

  constructor(
    private readonly db: Database,
    private readonly options: StorageManagerOptions,
  ) {}

  get maxBytes(): number {
    return this.options.maxBytes;
  }

  get usableBytes(): number {
    return Math.max(0, Math.min(this.options.hardBytes, this.options.maxBytes - this.options.reserveBytes));
  }

  totalBytes(): number {
    return this.db.sizeBytes();
  }

  private statsRow() {
    const bytes = this.totalBytes();
    const events = this.db.get<{ c: number }>("SELECT COUNT(*) AS c FROM events")?.c ?? 0;
    const oldest = this.db.get<{ ts: string | null }>("SELECT MIN(timestamp) AS ts FROM events")?.ts ?? null;
    const ratio = this.maxBytes > 0 ? bytes / this.maxBytes : 0;
    let alert: string | null = null;
    if (this.full || bytes > this.usableBytes || ratio >= 0.95) alert = "storage_hard_limit";
    else if (ratio >= 0.9) alert = "storage_90_percent";
    else if (ratio >= 0.8) alert = "storage_80_percent";
    return { bytes, events, oldest, alert };
  }

  private persist(stats: { bytes: number; events: number; oldest: string | null; alert: string | null }): void {
    const now = new Date().toISOString();
    this.db.execute(
      `INSERT INTO storage_stats
       (id, updated_at, db_bytes, max_bytes, soft_bytes, hard_bytes, events_count,
        oldest_event_at, last_prune_at, pruned_events, alert, full)
       VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         updated_at = excluded.updated_at,
         db_bytes = excluded.db_bytes,
         max_bytes = excluded.max_bytes,
         soft_bytes = excluded.soft_bytes,
         hard_bytes = excluded.hard_bytes,
         events_count = excluded.events_count,
         oldest_event_at = excluded.oldest_event_at,
         last_prune_at = COALESCE(excluded.last_prune_at, storage_stats.last_prune_at),
         pruned_events = excluded.pruned_events,
         alert = excluded.alert,
         full = excluded.full`,
      [
        now,
        stats.bytes,
        this.options.maxBytes,
        this.options.softBytes,
        this.options.hardBytes,
        stats.events,
        stats.oldest,
        this.lastPruneAt,
        this.prunedEvents,
        stats.alert,
        this.full ? 1 : 0,
      ],
    );
    if (stats.alert) {
      const level = stats.alert === "storage_80_percent" ? "warn" : "error";
      logger[level]({
        msg: "storage.alert",
        alert: stats.alert,
        db_bytes: stats.bytes,
        max_bytes: this.options.maxBytes,
        usable_bytes: this.usableBytes,
      });
    }
  }

  private incrementalVacuum(): void {
    try {
      this.db.raw().pragma("incremental_vacuum");
    } catch (err) {
      logger.warn({ msg: "storage.incremental_vacuum_failed", error: String(err) });
    }
  }

  private pruneOldest(batchSize = 500): number {
    const rows = this.db.all<{ event_id: string }>(
      `SELECT event_id FROM events
       WHERE event_type NOT IN ('investigation_started', 'investigation_finished')
       ORDER BY timestamp ASC, event_id ASC
       LIMIT ?`,
      [batchSize],
    );
    if (rows.length === 0) return 0;
    const ids = rows.map((row) => row.event_id);
    const placeholders = ids.map(() => "?").join(", ");
    this.db.transaction(() => {
      if (this.db.hasFts) {
        this.db.execute(`DELETE FROM events_fts WHERE event_id IN (${placeholders})`, ids);
      }
      this.db.execute(`DELETE FROM events WHERE event_id IN (${placeholders})`, ids);
    });
    this.prunedEvents += ids.length;
    this.lastPruneAt = new Date().toISOString();
    return ids.length;
  }

  private pruneUntil(targetBytes: number): void {
    for (let round = 0; round < 10_000; round += 1) {
      if (this.totalBytes() <= targetBytes) break;
      const removed = this.pruneOldest();
      if (removed === 0) break;
      this.incrementalVacuum();
    }
    this.lastPruneAt = new Date().toISOString();
  }

  maintain(): StorageStatus {
    const before = this.totalBytes();
    if (before > this.options.softBytes || before > this.usableBytes) {
      this.pruneUntil(Math.min(this.options.softBytes, this.usableBytes));
      this.incrementalVacuum();
    }
    const after = this.totalBytes();
    this.full = after >= this.usableBytes;
    const stats = this.statsRow();
    this.persist(stats);
    if (before !== after) {
      logger.info({
        msg: "storage.maintained",
        before_bytes: before,
        after_bytes: after,
        pruned_events: this.prunedEvents,
      });
    }
    return this.getStatusFrom(stats);
  }

  getStatus(): StorageStatus {
    const stats = this.statsRow();
    return this.getStatusFrom(stats);
  }

  private getStatusFrom(stats: { bytes: number; events: number; oldest: string | null; alert: string | null }): StorageStatus {
    return {
      db_bytes: stats.bytes,
      max_bytes: this.options.maxBytes,
      soft_bytes: this.options.softBytes,
      hard_bytes: this.options.hardBytes,
      reserve_bytes: this.options.reserveBytes,
      usable_bytes: this.usableBytes,
      events_count: stats.events,
      oldest_event_at: stats.oldest,
      last_prune_at: this.lastPruneAt,
      pruned_events: this.prunedEvents,
      alert: stats.alert,
      full: this.full,
    };
  }

  isFull(): boolean {
    return this.full;
  }

  canAccept(): boolean {
    if (!this.full) return true;
    this.maintain();
    return !this.full;
  }

  applyAgeRetention(deleteOlderThan: (days: number) => number): number {
    let total = 0;
    for (let round = 0; round < 100; round += 1) {
      const removed = deleteOlderThan(this.options.ordinaryRetentionDays);
      total += removed;
      if (removed < 5000) break;
    }
    if (total > 0) {
      this.prunedEvents += total;
      this.lastPruneAt = new Date().toISOString();
      this.incrementalVacuum();
      logger.info({ msg: "retention.purged_events", deleted: total, older_than_days: this.options.ordinaryRetentionDays });
    }
    return total;
  }
}
