import { describe, expect, it } from "vitest";

import { FixedWindowLimiter, TokenBucketLimiter } from "@steermate/daemon";

describe("browser rate limiters", () => {
  it("enforces token buckets with refill", () => {
    let now = 1_000;
    const limiter = new TokenBucketLimiter({
      ratePerSecond: 1,
      burst: 2,
      now: () => now,
    });

    expect(limiter.consume("client")).toBe(true);
    expect(limiter.consume("client")).toBe(true);
    expect(limiter.consume("client")).toBe(false);

    now += 1_000;
    expect(limiter.consume("client")).toBe(true);
    expect(limiter.consume("other")).toBe(true);
  });

  it("enforces fixed windows and resets", () => {
    let now = 1_000;
    const limiter = new FixedWindowLimiter({
      max: 2,
      windowMs: 100,
      now: () => now,
    });

    expect(limiter.consume("ip")).toBe(true);
    expect(limiter.consume("ip")).toBe(true);
    expect(limiter.consume("ip")).toBe(false);

    now += 101;
    expect(limiter.consume("ip")).toBe(true);

    expect(limiter.consume("ip")).toBe(true);
    limiter.reset("ip");
    expect(limiter.consume("ip")).toBe(true);
  });

  it("bounds key storage", () => {
    const limiter = new TokenBucketLimiter({
      ratePerSecond: 1,
      burst: 1,
      maxKeys: 2,
    });

    expect(limiter.consume("a")).toBe(true);
    expect(limiter.consume("b")).toBe(true);
    expect(limiter.consume("c")).toBe(true);
  });
});
