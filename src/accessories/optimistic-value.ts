/** How long to trust a successful SET over contradicting telemetry. */
export const HOLD_MS = 30_000;

/**
 * A value HomeKit can set and telemetry can report.
 *
 * The Hayward cloud keeps reporting the old state for a while after it
 * accepts a command, so applying telemetry blindly makes a tile flip back
 * right after it is tapped. While a SET is in flight, and for HOLD_MS after
 * it succeeds, contradicting telemetry is ignored; agreement ends the hold.
 */
export class OptimisticValue<T> {
  private reported: T;
  private pending: { value: T; until: number } | null = null;

  constructor(initial: T) {
    this.reported = initial;
  }

  get value(): T {
    return this.pending ? this.pending.value : this.reported;
  }

  report(value: T): void {
    this.reported = value;
    if (!this.pending) return;
    const inFlight = this.pending.until === Infinity;
    if (inFlight) return;
    if (value === this.pending.value || Date.now() >= this.pending.until) {
      this.pending = null;
    }
  }

  /** Apply `value` now, run the SET, and fall back to telemetry if it fails. */
  async set(value: T, send: () => Promise<void>): Promise<void> {
    const attempt = { value, until: Infinity };
    this.pending = attempt;
    try {
      await send();
      attempt.until = Date.now() + HOLD_MS;
    } catch (err) {
      // A newer SET may have replaced this one; leave that alone.
      if (this.pending === attempt) this.pending = null;
      throw err;
    }
  }
}
