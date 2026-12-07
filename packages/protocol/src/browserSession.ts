import { z } from "zod";

import { ContextUsageSchema, TimestampSchema } from "./identity.js";

export const BrowserCapabilitySchema = z.enum(["read", "control"]);
export type BrowserCapability = z.infer<typeof BrowserCapabilitySchema>;

export const BrowserCapabilitiesSchema = z
  .array(BrowserCapabilitySchema)
  .min(1)
  .max(2)
  .refine((capabilities) => new Set(capabilities).size === capabilities.length, {
    message: "Capabilities must be unique",
  });

export const BrowserAuthStateSchema = z
  .object({
    authenticated: z.boolean(),
    capabilities: BrowserCapabilitiesSchema.optional(),
    csrfToken: z.string().min(1).max(200).optional(),
    expiresAt: TimestampSchema.optional(),
  })
  .strict();

export type BrowserAuthState = z.infer<typeof BrowserAuthStateSchema>;

export const BrowserSessionSummarySchema = z
  .object({
    instanceId: z.string().min(1).max(128),
    sessionId: z.string().min(1).max(128),
    generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    pid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    cwd: z.string().min(1).max(4096),
    name: z.string().min(1).max(200).optional(),
    model: z.string().min(1).max(256).optional(),
    modelProvider: z.string().min(1).max(200).optional(),
    modelId: z.string().min(1).max(200).optional(),
    state: z.enum(["idle", "running", "waiting", "disconnected"]),
    startedAt: TimestampSchema,
    lastActivityAt: TimestampSchema,
    shared: z.literal(true),
    control: z.boolean(),
    connectionState: z.literal("connected"),
    contextUsage: ContextUsageSchema.optional(),
  })
  .strict();

export type BrowserSessionSummary = z.infer<typeof BrowserSessionSummarySchema>;
