import { z } from "zod";

import { CommandSchema } from "./commands.js";
import { WireErrorSchema } from "./errors.js";
import { EventEnvelopeSchema } from "./events.js";
import { ConnectionIdSchema, RequestIdSchema, TimestampSchema } from "./identity.js";
import { PROTOCOL_NAME } from "./version.js";
import { ProtocolVersionSchema } from "./versionSchema.js";

export type JsonValue =
  string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

export const JsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().refine(Number.isFinite, "Expected a finite number"),
    z.boolean(),
    z.null(),
    z.array(JsonValueSchema),
    z.record(z.string(), JsonValueSchema),
  ]),
);

export const PeerRoleSchema = z.enum(["extension", "browser"]);
export const PeerInfoSchema = z
  .object({
    name: z.string().min(1).max(64),
    version: z.string().min(1).max(32).optional(),
  })
  .strict();

export const HandshakeRequestSchema = z
  .object({
    type: z.literal("handshake"),
    requestId: RequestIdSchema,
    timestamp: TimestampSchema,
    protocol: z.literal(PROTOCOL_NAME),
    version: ProtocolVersionSchema,
    role: PeerRoleSchema,
    client: PeerInfoSchema.optional(),
  })
  .strict();

export const HandshakeResponseSchema = z
  .object({
    type: z.literal("handshake_response"),
    requestId: RequestIdSchema,
    timestamp: TimestampSchema,
    protocol: z.literal(PROTOCOL_NAME),
    version: ProtocolVersionSchema,
    role: PeerRoleSchema,
    connectionId: ConnectionIdSchema,
  })
  .strict();

export const RequestEnvelopeSchema = z
  .object({
    type: z.literal("request"),
    requestId: RequestIdSchema,
    timestamp: TimestampSchema,
    command: CommandSchema,
  })
  .strict();

export const ResponseSuccessSchema = z
  .object({
    type: z.literal("response"),
    requestId: RequestIdSchema,
    timestamp: TimestampSchema,
    ok: z.literal(true),
    result: JsonValueSchema,
  })
  .strict();

export const ResponseFailureSchema = z
  .object({
    type: z.literal("response"),
    requestId: RequestIdSchema,
    timestamp: TimestampSchema,
    ok: z.literal(false),
    error: WireErrorSchema,
  })
  .strict();

export const ResponseEnvelopeSchema = z.discriminatedUnion("ok", [
  ResponseSuccessSchema,
  ResponseFailureSchema,
]);

export const ProtocolErrorMessageSchema = z
  .object({
    type: z.literal("protocol_error"),
    timestamp: TimestampSchema,
    requestId: RequestIdSchema.optional(),
    error: WireErrorSchema,
  })
  .strict();

export const ClientMessageSchema = z.discriminatedUnion("type", [
  HandshakeRequestSchema,
  RequestEnvelopeSchema,
  EventEnvelopeSchema,
]);

export const ServerMessageSchema = z.union([
  HandshakeResponseSchema,
  ResponseEnvelopeSchema,
  EventEnvelopeSchema,
  ProtocolErrorMessageSchema,
]);

export const ProtocolMessageSchema = z.union([
  HandshakeRequestSchema,
  HandshakeResponseSchema,
  RequestEnvelopeSchema,
  ResponseEnvelopeSchema,
  EventEnvelopeSchema,
  ProtocolErrorMessageSchema,
]);

export type PeerRole = z.infer<typeof PeerRoleSchema>;
export type PeerInfo = z.infer<typeof PeerInfoSchema>;
export type HandshakeRequest = z.infer<typeof HandshakeRequestSchema>;
export type HandshakeResponse = z.infer<typeof HandshakeResponseSchema>;
export type RequestEnvelope = z.infer<typeof RequestEnvelopeSchema>;
export type ResponseSuccess = z.infer<typeof ResponseSuccessSchema>;
export type ResponseFailure = z.infer<typeof ResponseFailureSchema>;
export type ResponseEnvelope = z.infer<typeof ResponseEnvelopeSchema>;
export type ProtocolErrorMessage = z.infer<typeof ProtocolErrorMessageSchema>;
export type ClientMessage = z.infer<typeof ClientMessageSchema>;
export type ServerMessage = z.infer<typeof ServerMessageSchema>;
export type ProtocolMessage = z.infer<typeof ProtocolMessageSchema>;
