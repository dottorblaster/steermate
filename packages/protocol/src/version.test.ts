import { describe, expect, it } from "vitest";

import {
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  PROTOCOL_VERSION_MAJOR,
  PROTOCOL_VERSION_MINOR,
  formatProtocolVersion,
  isCompatibleProtocolVersion,
  isSupportedProtocolVersion,
} from "./version.js";
import { ProtocolVersionSchema } from "./versionSchema.js";

describe("protocol version", () => {
  it("identifies the Steermate protocol", () => {
    expect(PROTOCOL_NAME).toBe("steermate");
  });

  it("exposes the current major and minor version", () => {
    expect(PROTOCOL_VERSION).toEqual({
      major: PROTOCOL_VERSION_MAJOR,
      minor: PROTOCOL_VERSION_MINOR,
    });
    expect(formatProtocolVersion(PROTOCOL_VERSION)).toBe(
      `${PROTOCOL_VERSION_MAJOR}.${PROTOCOL_VERSION_MINOR}`,
    );
    expect(ProtocolVersionSchema.parse(PROTOCOL_VERSION)).toEqual(PROTOCOL_VERSION);
  });

  it("accepts the same major and an equal or lower minor version", () => {
    expect(isCompatibleProtocolVersion({ major: 1, minor: 0 })).toBe(true);
    expect(isSupportedProtocolVersion({ major: 1, minor: 0 })).toBe(true);
  });

  it("rejects a newer minor version", () => {
    expect(
      isCompatibleProtocolVersion({
        major: PROTOCOL_VERSION_MAJOR,
        minor: PROTOCOL_VERSION_MINOR + 1,
      }),
    ).toBe(false);
  });

  it("rejects a different major version", () => {
    expect(isCompatibleProtocolVersion({ major: 2, minor: 0 })).toBe(false);
    expect(isCompatibleProtocolVersion({ major: 0, minor: 9 })).toBe(false);
  });

  it("rejects malformed versions", () => {
    expect(ProtocolVersionSchema.safeParse({ major: 1, minor: -1 }).success).toBe(false);
    expect(ProtocolVersionSchema.safeParse({ major: 1.5, minor: 0 }).success).toBe(false);
    expect(ProtocolVersionSchema.safeParse({ major: 1 }).success).toBe(false);
    expect(ProtocolVersionSchema.safeParse({ major: 1, minor: 0, extra: true }).success).toBe(
      false,
    );
  });
});
