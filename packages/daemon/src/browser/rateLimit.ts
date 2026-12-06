export interface TokenBucketOptions {
  ratePerSecond: number;
  burst: number;
  now?: () => number;
  maxKeys?: number;
}

interface Bucket {
  tokens: number;
  updatedAt: number;
}

export class TokenBucketLimiter {
  private readonly ratePerSecond: number;
  private readonly burst: number;
  private readonly now: () => number;
  private readonly maxKeys: number;
  private readonly buckets = new Map<string, Bucket>();

  constructor(options: TokenBucketOptions) {
    assertPositive(options.ratePerSecond, "ratePerSecond");
    assertPositive(options.burst, "burst");
    this.ratePerSecond = options.ratePerSecond;
    this.burst = options.burst;
    this.now = options.now ?? Date.now;
    this.maxKeys = options.maxKeys ?? 1_024;
  }

  consume(key: string, cost = 1): boolean {
    const now = this.now();
    let bucket = this.buckets.get(key);

    if (!bucket) {
      this.prune(now);
      bucket = { tokens: this.burst, updatedAt: now };
      this.buckets.set(key, bucket);
    }

    const elapsedSeconds = Math.max(0, now - bucket.updatedAt) / 1_000;
    bucket.tokens = Math.min(this.burst, bucket.tokens + elapsedSeconds * this.ratePerSecond);
    bucket.updatedAt = now;

    if (bucket.tokens < cost) {
      return false;
    }

    bucket.tokens -= cost;
    return true;
  }

  remove(key: string): void {
    this.buckets.delete(key);
  }

  clear(): void {
    this.buckets.clear();
  }

  private prune(now: number): void {
    if (this.buckets.size < this.maxKeys) {
      return;
    }

    const idleThreshold = now - 10 * 60 * 1_000;

    for (const [key, bucket] of this.buckets) {
      if (bucket.updatedAt < idleThreshold) {
        this.buckets.delete(key);
      }
    }

    while (this.buckets.size >= this.maxKeys) {
      const oldest = this.buckets.keys().next().value as string | undefined;

      if (oldest === undefined) {
        return;
      }

      this.buckets.delete(oldest);
    }
  }
}

export interface FixedWindowOptions {
  max: number;
  windowMs: number;
  now?: () => number;
  maxKeys?: number;
}

interface Window {
  count: number;
  resetAt: number;
}

export class FixedWindowLimiter {
  private readonly max: number;
  private readonly windowMs: number;
  private readonly now: () => number;
  private readonly maxKeys: number;
  private readonly windows = new Map<string, Window>();

  constructor(options: FixedWindowOptions) {
    assertPositive(options.max, "max");
    assertPositive(options.windowMs, "windowMs");
    this.max = options.max;
    this.windowMs = options.windowMs;
    this.now = options.now ?? Date.now;
    this.maxKeys = options.maxKeys ?? 1_024;
  }

  consume(key: string): boolean {
    const now = this.now();
    let window = this.windows.get(key);

    if (!window || window.resetAt <= now) {
      if (!window && this.windows.size >= this.maxKeys) {
        this.prune(now);
      }

      window = { count: 0, resetAt: now + this.windowMs };
      this.windows.set(key, window);
    }

    if (window.count >= this.max) {
      return false;
    }

    window.count += 1;
    return true;
  }

  reset(key: string): void {
    this.windows.delete(key);
  }

  clear(): void {
    this.windows.clear();
  }

  private prune(now: number): void {
    for (const [key, window] of this.windows) {
      if (window.resetAt <= now) {
        this.windows.delete(key);
      }
    }

    while (this.windows.size >= this.maxKeys) {
      const oldest = this.windows.keys().next().value as string | undefined;

      if (oldest === undefined) {
        return;
      }

      this.windows.delete(oldest);
    }
  }
}

function assertPositive(value: number, name: string): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new RangeError(`${name} must be positive`);
  }
}
