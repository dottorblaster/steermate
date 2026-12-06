import { z } from "zod";

import { SessionInfoSchema, SequenceSchema, TimestampSchema } from "./identity.js";
import { JsonValueSchema } from "./json.js";

export const MAX_SNAPSHOT_MESSAGES = 1_000;
export const MAX_SNAPSHOT_TEXT_CHARS = 200_000;

export const SnapshotTextBlockSchema = z
  .object({
    type: z.literal("text"),
    text: z.string().max(MAX_SNAPSHOT_TEXT_CHARS),
  })
  .strict();

export const SnapshotThinkingBlockSchema = z
  .object({
    type: z.literal("thinking"),
    text: z.string().max(MAX_SNAPSHOT_TEXT_CHARS),
  })
  .strict();

export const SnapshotImageBlockSchema = z
  .object({
    type: z.literal("image"),
    mimeType: z.string().min(1).max(200),
  })
  .strict();

export const SnapshotToolCallBlockSchema = z
  .object({
    type: z.literal("toolCall"),
    toolCallId: z.string().min(1).max(200),
    name: z.string().min(1).max(200),
    arguments: JsonValueSchema,
    truncated: z.boolean().optional(),
  })
  .strict();

export const SnapshotContentBlockSchema = z.discriminatedUnion("type", [
  SnapshotTextBlockSchema,
  SnapshotThinkingBlockSchema,
  SnapshotImageBlockSchema,
  SnapshotToolCallBlockSchema,
]);

export const SnapshotMessageIdSchema = z.string().min(1).max(200);

export const SnapshotUserMessageSchema = z
  .object({
    kind: z.literal("user"),
    id: SnapshotMessageIdSchema,
    timestamp: TimestampSchema,
    content: z.array(SnapshotContentBlockSchema),
    truncated: z.boolean().optional(),
  })
  .strict();

export const SnapshotAssistantMessageSchema = z
  .object({
    kind: z.literal("assistant"),
    id: SnapshotMessageIdSchema,
    timestamp: TimestampSchema,
    content: z.array(SnapshotContentBlockSchema),
    provider: z.string().min(1).max(200).optional(),
    model: z.string().min(1).max(200).optional(),
    stopReason: z.string().min(1).max(40).optional(),
    errorMessage: z.string().max(4_000).optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

export const SnapshotToolResultMessageSchema = z
  .object({
    kind: z.literal("toolResult"),
    id: SnapshotMessageIdSchema,
    timestamp: TimestampSchema,
    toolCallId: z.string().min(1).max(200),
    toolName: z.string().min(1).max(200),
    content: z.array(SnapshotContentBlockSchema),
    isError: z.boolean(),
    durationMs: z.number().nonnegative().optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

export const SnapshotBashMessageSchema = z
  .object({
    kind: z.literal("bash"),
    id: SnapshotMessageIdSchema,
    timestamp: TimestampSchema,
    command: z.string().max(MAX_SNAPSHOT_TEXT_CHARS),
    output: z.string().max(MAX_SNAPSHOT_TEXT_CHARS),
    exitCode: z.number().int().optional(),
    cancelled: z.boolean(),
    truncated: z.boolean().optional(),
  })
  .strict();

export const SnapshotCustomMessageSchema = z
  .object({
    kind: z.literal("custom"),
    id: SnapshotMessageIdSchema,
    timestamp: TimestampSchema,
    customType: z.string().min(1).max(200),
    display: z.boolean(),
    content: z.array(SnapshotContentBlockSchema),
    truncated: z.boolean().optional(),
  })
  .strict();

export const SnapshotCompactionMessageSchema = z
  .object({
    kind: z.literal("compaction"),
    id: SnapshotMessageIdSchema,
    timestamp: TimestampSchema,
    summary: z.string().max(MAX_SNAPSHOT_TEXT_CHARS),
    tokensBefore: z.number().nonnegative().optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

export const SnapshotBranchSummaryMessageSchema = z
  .object({
    kind: z.literal("branchSummary"),
    id: SnapshotMessageIdSchema,
    timestamp: TimestampSchema,
    summary: z.string().max(MAX_SNAPSHOT_TEXT_CHARS),
    fromId: z.string().max(200).optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

export const SnapshotMessageSchema = z.discriminatedUnion("kind", [
  SnapshotUserMessageSchema,
  SnapshotAssistantMessageSchema,
  SnapshotToolResultMessageSchema,
  SnapshotBashMessageSchema,
  SnapshotCustomMessageSchema,
  SnapshotCompactionMessageSchema,
  SnapshotBranchSummaryMessageSchema,
]);

export const SnapshotBranchSchema = z
  .object({
    leafId: z.string().min(1).max(200).nullable(),
    entryCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export const SnapshotModelSchema = z
  .object({
    provider: z.string().min(1).max(200),
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(200).optional(),
  })
  .strict();

export const SessionSnapshotSchema = z
  .object({
    session: SessionInfoSchema,
    branch: SnapshotBranchSchema,
    messages: z.array(SnapshotMessageSchema).max(MAX_SNAPSHOT_MESSAGES),
    sequenceWatermark: SequenceSchema,
    capturedAt: TimestampSchema,
    model: SnapshotModelSchema.optional(),
    thinkingLevel: z.string().min(1).max(40).optional(),
    truncated: z.boolean(),
  })
  .strict();

export type SnapshotTextBlock = z.infer<typeof SnapshotTextBlockSchema>;
export type SnapshotThinkingBlock = z.infer<typeof SnapshotThinkingBlockSchema>;
export type SnapshotImageBlock = z.infer<typeof SnapshotImageBlockSchema>;
export type SnapshotToolCallBlock = z.infer<typeof SnapshotToolCallBlockSchema>;
export type SnapshotContentBlock = z.infer<typeof SnapshotContentBlockSchema>;
export type SnapshotUserMessage = z.infer<typeof SnapshotUserMessageSchema>;
export type SnapshotAssistantMessage = z.infer<typeof SnapshotAssistantMessageSchema>;
export type SnapshotToolResultMessage = z.infer<typeof SnapshotToolResultMessageSchema>;
export type SnapshotBashMessage = z.infer<typeof SnapshotBashMessageSchema>;
export type SnapshotCustomMessage = z.infer<typeof SnapshotCustomMessageSchema>;
export type SnapshotCompactionMessage = z.infer<typeof SnapshotCompactionMessageSchema>;
export type SnapshotBranchSummaryMessage = z.infer<typeof SnapshotBranchSummaryMessageSchema>;
export type SnapshotMessage = z.infer<typeof SnapshotMessageSchema>;
export type SnapshotBranch = z.infer<typeof SnapshotBranchSchema>;
export type SnapshotModel = z.infer<typeof SnapshotModelSchema>;
export type SessionSnapshot = z.infer<typeof SessionSnapshotSchema>;
