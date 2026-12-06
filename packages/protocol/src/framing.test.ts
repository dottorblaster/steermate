import { describe, expect, it } from "vitest";

import { ProtocolError } from "./errors.js";
import { NdjsonDecoder, encodeNdjson } from "./framing.js";

const encoder = new TextEncoder();

function frame(value: unknown): Uint8Array {
  return encoder.encode(`${JSON.stringify(value)}\n`);
}

function bytes(value: string): Uint8Array {
  return encoder.encode(value);
}

function concat(...chunks: Uint8Array[]): Uint8Array {
  const length = chunks.reduce((total, chunk) => total + chunk.length, 0);
  const result = new Uint8Array(length);
  let offset = 0;

  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }

  return result;
}

describe("NDJSON framing", () => {
  it("decodes one complete frame", () => {
    const decoder = new NdjsonDecoder();
    expect(decoder.push(frame({ type: "one" }))).toEqual([{ type: "one" }]);
    expect(decoder.bufferedBytes).toBe(0);
  });

  it("decodes multiple frames from one chunk", () => {
    const decoder = new NdjsonDecoder();
    expect(
      decoder.push(concat(frame({ value: 1 }), frame({ value: 2 }), frame({ value: 3 }))),
    ).toEqual([{ value: 1 }, { value: 2 }, { value: 3 }]);
  });

  it("decodes a frame fragmented across chunks", () => {
    const decoder = new NdjsonDecoder();
    const encoded = frame({ value: "fragmented" });

    expect(decoder.push(encoded.subarray(0, 4))).toEqual([]);
    expect(decoder.push(encoded.subarray(4, 10))).toEqual([]);
    expect(decoder.push(encoded.subarray(10))).toEqual([{ value: "fragmented" }]);
  });

  it("handles a multibyte UTF-8 sequence split across chunks", () => {
    const decoder = new NdjsonDecoder();
    const encoded = frame({ value: "snowman ☃ and rocket 🚀" });
    const snowmanStart = encoded.indexOf(0xe2);

    expect(decoder.push(encoded.subarray(0, snowmanStart + 1))).toEqual([]);
    expect(decoder.push(encoded.subarray(snowmanStart + 1, snowmanStart + 2))).toEqual([]);
    expect(decoder.push(encoded.subarray(snowmanStart + 2))).toEqual([
      { value: "snowman ☃ and rocket 🚀" },
    ]);
  });

  it("handles a frame ending exactly at a newline boundary", () => {
    const decoder = new NdjsonDecoder();
    const encoded = frame({ value: "boundary" });

    expect(decoder.push(encoded.subarray(0, encoded.length - 1))).toEqual([]);
    expect(decoder.push(encoded.subarray(encoded.length - 1))).toEqual([{ value: "boundary" }]);
    expect(decoder.push(frame({ value: "next" }))).toEqual([{ value: "next" }]);
  });

  it("accepts CRLF frames and ignores blank lines", () => {
    const decoder = new NdjsonDecoder();
    expect(decoder.push(bytes('\r\n\n{"value":1}\r\n'))).toEqual([{ value: 1 }]);
  });

  it("rejects invalid JSON", () => {
    const decoder = new NdjsonDecoder();

    expect(() => decoder.push(bytes("{not-json}\n"))).toThrowError(ProtocolError);
    expect(() => decoder.push(bytes("{not-json}\n"))).toThrowError(
      expect.objectContaining({ code: "invalid_json" }),
    );
  });

  it("rejects invalid UTF-8", () => {
    const decoder = new NdjsonDecoder();

    expect(() => decoder.push(new Uint8Array([0xff, 0xfe, 0x0a]))).toThrowError(
      expect.objectContaining({ code: "invalid_encoding" }),
    );
  });

  it("rejects an oversized frame ending in a newline", () => {
    const decoder = new NdjsonDecoder({ maxFrameBytes: 8, maxBufferBytes: 32 });

    expect(() => decoder.push(bytes('{"long":"value"}\n'))).toThrowError(
      expect.objectContaining({ code: "message_too_large" }),
    );
  });

  it("rejects an oversized incomplete frame before buffering without bound", () => {
    const decoder = new NdjsonDecoder({ maxFrameBytes: 8, maxBufferBytes: 32 });

    expect(() => decoder.push(bytes('{"long":"unterminated'))).toThrowError(
      expect.objectContaining({ code: "message_too_large" }),
    );
  });

  it("rejects oversized buffered input", () => {
    const decoder = new NdjsonDecoder({ maxFrameBytes: 8, maxBufferBytes: 16 });

    expect(() => decoder.push(new Uint8Array(17).fill(0x61))).toThrowError(
      expect.objectContaining({ code: "buffer_limit_exceeded" }),
    );
  });

  it("reports an incomplete trailing frame on connection close", () => {
    const decoder = new NdjsonDecoder();
    decoder.push(bytes('{"value":'));

    expect(() => decoder.finish()).toThrowError(
      expect.objectContaining({ code: "incomplete_frame" }),
    );
  });

  it("accepts an empty trailing buffer and whitespace-only trailing data", () => {
    const decoder = new NdjsonDecoder();
    decoder.push(frame({ value: 1 }));
    decoder.push(bytes(" \r\n\t"));
    expect(() => decoder.finish()).not.toThrow();
  });

  it("encodes a newline-delimited JSON frame", () => {
    const encoded = encodeNdjson({ value: "encoded" });
    expect(encoded[encoded.length - 1]).toBe(0x0a);

    const decoder = new NdjsonDecoder();
    expect(decoder.push(encoded)).toEqual([{ value: "encoded" }]);
  });

  it("rejects non-serializable values and oversized encoded frames", () => {
    const circular: Record<string, unknown> = {};
    circular.self = circular;

    expect(() => encodeNdjson(circular)).toThrowError(
      expect.objectContaining({ code: "invalid_message" }),
    );
    expect(() => encodeNdjson({ value: "too large" }, 4)).toThrowError(
      expect.objectContaining({ code: "message_too_large" }),
    );
  });
});
