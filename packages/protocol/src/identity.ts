import { z } from "zod";

import { ProtocolVersionSchema } from "./versionSchema.js";

const IDENTIFIER_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;

export const IdentifierSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(IDENTIFIER_PATTERN, "Identifier contains unsupported characters");

export const InstanceIdSchema = IdentifierSchema.brand<"InstanceId">();
export const SessionIdSchema = IdentifierSchema.brand<"SessionId">();
export const ConnectionIdSchema = IdentifierSchema.brand<"ConnectionId">();
export const RequestIdSchema = IdentifierSchema.brand<"RequestId">();
export const DaemonInstanceIdSchema = IdentifierSchema.brand<"DaemonInstanceId">();

export type InstanceId = z.infer<typeof InstanceIdSchema>;
export type SessionId = z.infer<typeof SessionIdSchema>;
export type ConnectionId = z.infer<typeof ConnectionIdSchema>;
export type RequestId = z.infer<typeof RequestIdSchema>;
export type DaemonInstanceId = z.infer<typeof DaemonInstanceIdSchema>;

export const SessionGenerationSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const SequenceSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const TimestampSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export type SessionGeneration = z.infer<typeof SessionGenerationSchema>;
export type Sequence = z.infer<typeof SequenceSchema>;
export type Timestamp = z.infer<typeof TimestampSchema>;

export const SessionIdentitySchema = z
  .object({
    instanceId: InstanceIdSchema,
    sessionId: SessionIdSchema,
    generation: SessionGenerationSchema,
  })
  .strict();

export type SessionIdentity = z.infer<typeof SessionIdentitySchema>;

export const SessionStateSchema = z.enum(["idle", "running", "waiting", "disconnected"]);

export type SessionState = z.infer<typeof SessionStateSchema>;

export const ContextUsageSchema = z
  .object({
    tokens: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    contextWindow: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    percent: z.number().nonnegative().max(100).nullable(),
  })
  .strict();

export type ContextUsage = z.infer<typeof ContextUsageSchema>;

export const SessionInfoSchema = z
  .object({
    instanceId: InstanceIdSchema,
    sessionId: SessionIdSchema,
    generation: SessionGenerationSchema,
    pid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    cwd: z.string().min(1).max(4096),
    name: z.string().min(1).max(200).optional(),
    model: z.string().min(1).max(256).optional(),
    modelProvider: z.string().min(1).max(200).optional(),
    modelId: z.string().min(1).max(200).optional(),
    state: SessionStateSchema,
    startedAt: TimestampSchema,
    lastActivityAt: TimestampSchema,
    contextUsage: ContextUsageSchema.optional(),
  })
  .strict();

export type SessionInfo = z.infer<typeof SessionInfoSchema>;

export const BrowserBindingSchema = z
  .object({
    host: z.string().min(1).max(255),
    port: z.number().int().min(1).max(65_535),
    publicOrigin: z.string().min(1).max(2_048).optional(),
  })
  .strict();

export type BrowserBinding = z.infer<typeof BrowserBindingSchema>;

export const DaemonInfoSchema = z
  .object({
    instanceId: DaemonInstanceIdSchema,
    pid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    startedAt: TimestampSchema,
    protocolVersion: ProtocolVersionSchema,
    packageVersion: z.string().min(1).max(32).optional(),
    idleShutdownTimeoutMs: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    browser: BrowserBindingSchema.optional(),
  })
  .strict();

export type DaemonInfo = z.infer<typeof DaemonInfoSchema>;
