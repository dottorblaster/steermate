import { z } from "zod";

import {
  InstanceIdSchema,
  SessionGenerationSchema,
  SessionIdSchema,
  SessionStateSchema,
  SequenceSchema,
  TimestampSchema,
} from "./identity.js";

export const SessionStateChangedEventSchema = z
  .object({
    type: z.literal("session.state_changed"),
    state: SessionStateSchema,
  })
  .strict();

export const SessionInfoChangedEventSchema = z
  .object({
    type: z.literal("session.info_changed"),
    name: z.string().min(1).max(200).optional(),
    model: z.string().min(1).max(256).optional(),
  })
  .strict();

export const SessionNoticeEventSchema = z
  .object({
    type: z.literal("session.notice"),
    level: z.enum(["info", "warning", "error"]),
    message: z.string().min(1).max(500),
  })
  .strict();

export const SessionEventSchema = z.discriminatedUnion("type", [
  SessionStateChangedEventSchema,
  SessionInfoChangedEventSchema,
  SessionNoticeEventSchema,
]);

export type SessionEvent = z.infer<typeof SessionEventSchema>;

export const EventEnvelopeSchema = z
  .object({
    type: z.literal("event"),
    instanceId: InstanceIdSchema,
    sessionId: SessionIdSchema,
    generation: SessionGenerationSchema,
    sequence: SequenceSchema,
    timestamp: TimestampSchema,
    event: SessionEventSchema,
  })
  .strict();

export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;
