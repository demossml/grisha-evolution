import { logger } from "./logger.js";

export const SystemState = {
  STARTING: "STARTING",
  RUNNING: "RUNNING",
  OBSERVING: "OBSERVING",
  ANALYZING: "ANALYZING",
  PUBLISHING: "PUBLISHING",
  DEGRADED: "DEGRADED",
  PAUSED: "PAUSED",
  STOPPED: "STOPPED",
  ERROR: "ERROR",
} as const;
export type SystemState = (typeof SystemState)[keyof typeof SystemState];

export class EvolutionLifecycle {
  state: SystemState = SystemState.STOPPED;
  private previous: SystemState = SystemState.STOPPED;

  transition(newState: SystemState): void {
    this.previous = this.state;
    this.state = newState;
    logger.info({
      msg: "lifecycle.transition",
      from_state: this.previous,
      to_state: newState,
    });
  }

  pause(): void {
    if (this.state !== SystemState.STOPPED && this.state !== SystemState.ERROR) {
      this.transition(SystemState.PAUSED);
    }
  }

  resume(): void {
    if (this.state === SystemState.PAUSED) this.transition(SystemState.RUNNING);
  }

  get isActive(): boolean {
    return (
      this.state === SystemState.RUNNING ||
      this.state === SystemState.OBSERVING ||
      this.state === SystemState.ANALYZING ||
      this.state === SystemState.PUBLISHING
    );
  }
}
