import { describe, expect, it } from "vitest";

import {
  PROTOCOL_NAME,
  PROTOCOL_VERSION,
  ProtocolVersionSchema,
  isSupportedProtocolVersion,
} from "./version.js";

describe("protocol version", () => {
  it("identifies the Steermate protocol", () => {
    expect(PROTOCOL_NAME).toBe("steermate");
  });

  it("accepts the current protocol version", () => {
    expect(ProtocolVersionSchema.parse(PROTOCOL_VERSION)).toBe(PROTOCOL_VERSION);
    expect(isSupportedProtocolVersion(PROTOCOL_VERSION)).toBe(true);
  });

  it("rejects unsupported protocol versions", () => {
    expect(isSupportedProtocolVersion(PROTOCOL_VERSION + 1)).toBe(false);
    expect(isSupportedProtocolVersion(0)).toBe(false);
    expect(ProtocolVersionSchema.safeParse(PROTOCOL_VERSION + 1).success).toBe(false);
  });
});
