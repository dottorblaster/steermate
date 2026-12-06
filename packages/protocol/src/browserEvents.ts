import { z } from "zod";

import { SessionEventSchema } from "./events.js";
import {
  DaemonInstanceIdSchema,
  InstanceIdSchema,
  SessionGenerationSchema,
  SessionIdSchema,
  SequenceSchema,
  TimestampSchema,
} from "./identity.js";

export const BrowserStreamIdentitySchema = z
  .object({
    daemonInstanceId: DaemonInstanceIdSchema,
    instanceId: InstanceIdSchema,
    sessionId: SessionIdSchema,
    generation: SessionGenerationSchema,
  })
  .strict();

export type BrowserStreamIdentity = z.infer<typeof BrowserStreamIdentitySchema>;

export const BrowserStreamEventSchema = z
  .object({
    stream: BrowserStreamIdentitySchema,
    sequence: SequenceSchema,
    timestamp: TimestampSchema,
    event: SessionEventSchema,
  })
  .strict();

export type BrowserStreamEvent = z.infer<typeof BrowserStreamEventSchema>;

export const BrowserResyncReasonSchema = z.enum([
  "replay_gap",
  "buffer_unavailable",
  "generation_changed",
  "session_changed",
  "sharing_revoked",
  "daemon_restart",
  "subscription_invalid",
]);

export type BrowserResyncReason = z.infer<typeof BrowserResyncReasonSchema>;

export function browserStreamKey(stream: BrowserStreamIdentity): string {
  return `${stream.daemonInstanceId}:${stream.instanceId}:${stream.sessionId}:${stream.generation}`;
}

export function browserStreamIdentityOf(
  daemonInstanceId: string,
  session: { instanceId: string; sessionId: string; generation: number },
): BrowserStreamIdentity {
  return BrowserStreamIdentitySchema.parse({
    daemonInstanceId,
    instanceId: session.instanceId,
    sessionId: session.sessionId,
    generation: session.generation,
  });
}
