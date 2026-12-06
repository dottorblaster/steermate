import { z } from "zod";

export const PROTOCOL_NAME = "steermate";
export const PROTOCOL_VERSION = 1;

export const ProtocolVersionSchema = z.literal(PROTOCOL_VERSION);

export type ProtocolVersion = z.infer<typeof ProtocolVersionSchema>;

export function isSupportedProtocolVersion(version: number): version is ProtocolVersion {
  return ProtocolVersionSchema.safeParse(version).success;
}
