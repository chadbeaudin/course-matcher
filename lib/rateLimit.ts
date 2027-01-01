export class SlidingWindowLimiter {
  private readonly log = new Map<string, number[]>();

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number
  ) {}

  allow(key: string): boolean {
    const now = Date.now();
    const cutoff = now - this.windowMs;
    const recent = (this.log.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= this.maxRequests) {
      this.log.set(key, recent);
      return false;
    }
    recent.push(now);
    this.log.set(key, recent);
    if (this.log.size > 1000) {
      for (const [k, times] of this.log) {
        if (times.every((t) => t <= cutoff)) this.log.delete(k);
      }
    }
    return true;
  }

  clear(): void {
    this.log.clear();
  }
}

export const generateLimiter = new SlidingWindowLimiter(20, 60_000);
