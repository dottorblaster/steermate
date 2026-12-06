import { describe, expect, it, vi } from "vitest";

import { BoundedWriteQueue } from "./writeQueue.js";

describe("BoundedWriteQueue", () => {
  it("writes immediately when the transport accepts data", () => {
    const write = vi.fn(() => true);
    const onOverflow = vi.fn();
    const queue = new BoundedWriteQueue({ maxQueuedBytes: 16, write, onOverflow });

    queue.enqueue(new Uint8Array([1, 2, 3]));

    expect(write).toHaveBeenCalledTimes(1);
    expect(queue.pendingBytes).toBe(0);
    expect(queue.isBlocked).toBe(false);
    expect(onOverflow).not.toHaveBeenCalled();
  });

  it("queues data after backpressure and drains in order", () => {
    const written: number[] = [];
    let accept = false;
    const queue = new BoundedWriteQueue({
      maxQueuedBytes: 16,
      write: (chunk) => {
        written.push(chunk[0] ?? -1);
        return accept;
      },
      onOverflow: vi.fn(),
    });

    queue.enqueue(new Uint8Array([1]));
    queue.enqueue(new Uint8Array([2]));
    queue.enqueue(new Uint8Array([3]));

    expect(written).toEqual([1]);
    expect(queue.pendingBytes).toBe(2);
    expect(queue.isBlocked).toBe(true);

    accept = true;
    queue.drain();

    expect(written).toEqual([1, 2, 3]);
    expect(queue.pendingBytes).toBe(0);
    expect(queue.isBlocked).toBe(false);
  });

  it("calls onOverflow and clears queued data when the limit is exceeded", () => {
    const onOverflow = vi.fn();
    const queue = new BoundedWriteQueue({
      maxQueuedBytes: 2,
      write: () => false,
      onOverflow,
    });

    queue.enqueue(new Uint8Array([1]));
    queue.enqueue(new Uint8Array([2, 3]));
    queue.enqueue(new Uint8Array([4]));

    expect(onOverflow).toHaveBeenCalledTimes(1);
    expect(queue.pendingBytes).toBe(0);
  });

  it("ignores writes after clear", () => {
    const write = vi.fn(() => true);
    const queue = new BoundedWriteQueue({
      maxQueuedBytes: 16,
      write,
      onOverflow: vi.fn(),
    });

    queue.clear();
    queue.enqueue(new Uint8Array([1]));

    expect(write).not.toHaveBeenCalled();
  });

  it("rejects invalid queue limits", () => {
    expect(
      () =>
        new BoundedWriteQueue({
          maxQueuedBytes: 0,
          write: () => true,
          onOverflow: vi.fn(),
        }),
    ).toThrow(RangeError);
  });
});
