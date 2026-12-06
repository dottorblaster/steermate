import { z } from "zod";

import {
  BrowserResyncReasonSchema,
  BrowserStreamEventSchema,
  BrowserStreamIdentitySchema,
} from "./browserEvents.js";
import { BrowserCommandSchema } from "./commands.js";
import {
  HandshakeRequestSchema,
  HandshakeResponseSchema,
  ProtocolErrorMessageSchema,
  ResponseEnvelopeSchema,
} from "./envelopes.js";
import { RequestIdSchema, TimestampSchema } from "./identity.js";

export const BrowserRequestEnvelopeSchema = z
  .object({
    type: z.literal("request"),
    requestId: RequestIdSchema,
    timestamp: TimestampSchema,
    command: BrowserCommandSchema,
  })
  .strict();

export const BrowserClientMessageSchema = z.union([
  HandshakeRequestSchema,
  BrowserRequestEnvelopeSchema,
]);

export const BrowserSessionEventMessageSchema = z
  .object({
    type: z.literal("session_event"),
    subscriptionId: z.string().min(1).max(128),
    stream: BrowserStreamIdentitySchema,
    sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    timestamp: TimestampSchema,
    event: BrowserStreamEventSchema.shape.event,
  })
  .strict();

export const BrowserResyncRequiredMessageSchema = z
  .object({
    type: z.literal("session.resync_required"),
    subscriptionId: z.string().min(1).max(128).optional(),
    stream: BrowserStreamIdentitySchema.optional(),
    reason: BrowserResyncReasonSchema,
    message: z.string().min(1).max(500).optional(),
  })
  .strict();

export const BrowserNoticeMessageSchema = z
  .object({
    type: z.literal("browser.notice"),
    level: z.enum(["info", "warning", "error"]),
    code: z.string().min(1).max(64),
    message: z.string().min(1).max(500),
  })
  .strict();

export const BrowserServerMessageSchema = z.union([
  HandshakeResponseSchema,
  ResponseEnvelopeSchema,
  BrowserSessionEventMessageSchema,
  BrowserResyncRequiredMessageSchema,
  BrowserNoticeMessageSchema,
  ProtocolErrorMessageSchema,
]);

export type BrowserRequestEnvelope = z.infer<typeof BrowserRequestEnvelopeSchema>;
export type BrowserClientMessage = z.infer<typeof BrowserClientMessageSchema>;
export type BrowserSessionEventMessage = z.infer<typeof BrowserSessionEventMessageSchema>;
export type BrowserResyncRequiredMessage = z.infer<typeof BrowserResyncRequiredMessageSchema>;
export type BrowserNoticeMessage = z.infer<typeof BrowserNoticeMessageSchema>;
export type BrowserServerMessage = z.infer<typeof BrowserServerMessageSchema>;
