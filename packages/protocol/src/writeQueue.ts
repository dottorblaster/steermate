export interface BoundedWriteQueueOptions {
  maxQueuedBytes: number;
  write: (chunk: Uint8Array) => boolean;
  onOverflow: () => void;
}

export const DEFAULT_MAX_WRITE_QUEUE_BYTES = 8 * 1024 * 1024;

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

export class BoundedWriteQueue {
  private readonly maxQueuedBytes: number;
  private readonly writeChunk: (chunk: Uint8Array) => boolean;
  private readonly onOverflow: () => void;
  private queue: Uint8Array[] = [];
  private queuedBytes = 0;
  private blocked = false;
  private closed = false;

  constructor(options: BoundedWriteQueueOptions) {
    this.maxQueuedBytes = options.maxQueuedBytes;
    this.writeChunk = options.write;
    this.onOverflow = options.onOverflow;
    assertPositiveInteger(this.maxQueuedBytes, "maxQueuedBytes");
  }

  get pendingBytes(): number {
    return this.queuedBytes;
  }

  get isBlocked(): boolean {
    return this.blocked;
  }

  enqueue(chunk: Uint8Array): void {
    if (this.closed || chunk.length === 0) {
      return;
    }

    if (chunk.length > this.maxQueuedBytes) {
      this.failOverflow();
      return;
    }

    if (!this.blocked && this.queue.length === 0) {
      if (!this.writeChunk(chunk)) {
        this.blocked = true;
      }

      return;
    }

    if (this.queuedBytes + chunk.length > this.maxQueuedBytes) {
      this.failOverflow();
      return;
    }

    this.queue.push(chunk);
    this.queuedBytes += chunk.length;
  }

  drain(): void {
    if (this.closed || !this.blocked) {
      return;
    }

    this.blocked = false;

    while (this.queue.length > 0) {
      const chunk = this.queue.shift();

      if (!chunk) {
        break;
      }

      this.queuedBytes -= chunk.length;

      if (!this.writeChunk(chunk)) {
        this.blocked = true;
        break;
      }
    }
  }

  clear(): void {
    this.closed = true;
    this.queue = [];
    this.queuedBytes = 0;
    this.blocked = false;
  }

  private failOverflow(): void {
    this.queue = [];
    this.queuedBytes = 0;
    this.blocked = false;
    this.closed = true;
    this.onOverflow();
  }
}
