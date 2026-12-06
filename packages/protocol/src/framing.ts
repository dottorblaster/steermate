import { ProtocolError } from "./errors.js";

export const DEFAULT_MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const DEFAULT_MAX_BUFFER_BYTES = 8 * 1024 * 1024;

export interface NdjsonDecoderOptions {
  maxFrameBytes?: number;
  maxBufferBytes?: number;
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}

function concatBytes(first: Uint8Array, second: Uint8Array): Uint8Array {
  if (first.length === 0) {
    return second;
  }

  if (second.length === 0) {
    return first;
  }

  const combined = new Uint8Array(first.length + second.length);
  combined.set(first, 0);
  combined.set(second, first.length);
  return combined;
}

export class NdjsonDecoder {
  private readonly maxFrameBytes: number;
  private readonly maxBufferBytes: number;
  private readonly textDecoder = new TextDecoder("utf-8", { fatal: true });
  private buffer = new Uint8Array(0);

  constructor(options: NdjsonDecoderOptions = {}) {
    this.maxFrameBytes = options.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES;
    this.maxBufferBytes = options.maxBufferBytes ?? DEFAULT_MAX_BUFFER_BYTES;
    assertPositiveInteger(this.maxFrameBytes, "maxFrameBytes");
    assertPositiveInteger(this.maxBufferBytes, "maxBufferBytes");

    if (this.maxBufferBytes < this.maxFrameBytes) {
      throw new RangeError("maxBufferBytes must be greater than or equal to maxFrameBytes");
    }
  }

  get bufferedBytes(): number {
    return this.buffer.length;
  }

  push(chunk: Uint8Array): unknown[] {
    if (chunk.length === 0) {
      return [];
    }

    if (this.buffer.length + chunk.length > this.maxBufferBytes) {
      throw new ProtocolError(
        "buffer_limit_exceeded",
        `Buffered NDJSON data exceeded ${this.maxBufferBytes} bytes`,
      );
    }

    const combined = concatBytes(this.buffer, chunk);
    const messages: unknown[] = [];
    let frameStart = 0;

    for (let index = 0; index < combined.length; index += 1) {
      if (combined[index] !== 0x0a) {
        continue;
      }

      const frame = combined.subarray(frameStart, index);
      this.decodeFrame(frame, messages);
      frameStart = index + 1;
    }

    const remainder = combined.subarray(frameStart);

    if (remainder.length > this.maxFrameBytes) {
      throw new ProtocolError(
        "message_too_large",
        `NDJSON frame exceeded ${this.maxFrameBytes} bytes`,
      );
    }

    this.buffer = remainder.length === 0 ? new Uint8Array(0) : remainder.slice();
    return messages;
  }

  finish(): void {
    if (this.buffer.length === 0) {
      return;
    }

    const text = this.decodeText(this.buffer);

    if (text.trim().length > 0) {
      throw new ProtocolError(
        "incomplete_frame",
        "Connection closed with an incomplete NDJSON frame",
      );
    }

    this.buffer = new Uint8Array(0);
  }

  reset(): void {
    this.buffer = new Uint8Array(0);
  }

  private decodeFrame(frame: Uint8Array, messages: unknown[]): void {
    if (frame.length > this.maxFrameBytes) {
      throw new ProtocolError(
        "message_too_large",
        `NDJSON frame exceeded ${this.maxFrameBytes} bytes`,
      );
    }

    const withoutCarriageReturn =
      frame.length > 0 && frame[frame.length - 1] === 0x0d ? frame.subarray(0, -1) : frame;

    const text = this.decodeText(withoutCarriageReturn);

    if (text.trim().length === 0) {
      return;
    }

    let parsed: unknown;

    try {
      parsed = JSON.parse(text);
    } catch (error) {
      throw new ProtocolError("invalid_json", "NDJSON frame contains invalid JSON", {
        cause: error,
      });
    }

    messages.push(parsed);
  }

  private decodeText(bytes: Uint8Array): string {
    try {
      return this.textDecoder.decode(bytes);
    } catch (error) {
      throw new ProtocolError("invalid_encoding", "NDJSON frame is not valid UTF-8", {
        cause: error,
      });
    }
  }
}

export function encodeNdjson(value: unknown, maxFrameBytes = DEFAULT_MAX_FRAME_BYTES): Uint8Array {
  assertPositiveInteger(maxFrameBytes, "maxFrameBytes");

  let serialized: string | undefined;

  try {
    serialized = JSON.stringify(value);
  } catch (error) {
    throw new ProtocolError("invalid_message", "Message is not JSON serializable", {
      cause: error,
    });
  }

  if (serialized === undefined) {
    throw new ProtocolError("invalid_message", "Message is not JSON serializable");
  }

  const bytes = new TextEncoder().encode(serialized);

  if (bytes.length > maxFrameBytes) {
    throw new ProtocolError("message_too_large", `NDJSON frame exceeded ${maxFrameBytes} bytes`);
  }

  const result = new Uint8Array(bytes.length + 1);
  result.set(bytes, 0);
  result[bytes.length] = 0x0a;
  return result;
}
