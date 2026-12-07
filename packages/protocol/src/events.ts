import { z } from "zod";

import {
  ContextUsageSchema,
  InstanceIdSchema,
  SessionGenerationSchema,
  SessionIdSchema,
  SessionStateSchema,
  SequenceSchema,
  TimestampSchema,
} from "./identity.js";
import { JsonValueSchema } from "./json.js";
import {
  SnapshotContentBlockSchema,
  SnapshotMessageIdSchema,
  SnapshotMessageSchema,
} from "./snapshot.js";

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
    modelProvider: z.string().min(1).max(200).optional(),
    modelId: z.string().min(1).max(200).optional(),
  })
  .strict();

export const SessionNoticeEventSchema = z
  .object({
    type: z.literal("session.notice"),
    level: z.enum(["info", "warning", "error"]),
    message: z.string().min(1).max(500),
  })
  .strict();

export const SessionModelChangedEventSchema = z
  .object({
    type: z.literal("session.model_changed"),
    provider: z.string().min(1).max(200),
    id: z.string().min(1).max(200),
    name: z.string().min(1).max(200).optional(),
  })
  .strict();

export const SessionBranchChangedEventSchema = z
  .object({
    type: z.literal("session.branch_changed"),
    leafId: z.string().min(1).max(200).nullable(),
    previousLeafId: z.string().min(1).max(200).nullable(),
  })
  .strict();

export const SessionContextUsageChangedEventSchema = z
  .object({
    type: z.literal("session.context_usage_changed"),
    contextUsage: ContextUsageSchema.optional(),
  })
  .strict();

export const AgentStartedEventSchema = z.object({ type: z.literal("agent.started") }).strict();

export const AgentEndedEventSchema = z
  .object({
    type: z.literal("agent.ended"),
    messageCount: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();

export const AgentSettledEventSchema = z
  .object({
    type: z.literal("agent.settled"),
    aborted: z.boolean(),
  })
  .strict();

export const MessageStartedEventSchema = z
  .object({
    type: z.literal("message.started"),
    message: SnapshotMessageSchema,
  })
  .strict();

export const MessageDeltaEventSchema = z
  .object({
    type: z.literal("message.delta"),
    messageId: SnapshotMessageIdSchema,
    contentIndex: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    block: z.enum(["text", "thinking", "toolCall"]),
    delta: z.string().max(64_000),
    replace: z.literal(false),
  })
  .strict();

export const MessageCompletedEventSchema = z
  .object({
    type: z.literal("message.completed"),
    message: SnapshotMessageSchema,
    replace: z.literal(true),
  })
  .strict();

export const ToolStartedEventSchema = z
  .object({
    type: z.literal("tool.started"),
    toolCallId: z.string().min(1).max(200),
    toolName: z.string().min(1).max(200),
    arguments: JsonValueSchema,
    parentToolCallId: z.string().min(1).max(200).optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

export const ToolUpdatedEventSchema = z
  .object({
    type: z.literal("tool.updated"),
    toolCallId: z.string().min(1).max(200),
    toolName: z.string().min(1).max(200),
    content: z.array(SnapshotContentBlockSchema).optional(),
    details: JsonValueSchema.optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

export const ToolCompletedEventSchema = z
  .object({
    type: z.literal("tool.completed"),
    toolCallId: z.string().min(1).max(200),
    toolName: z.string().min(1).max(200),
    content: z.array(SnapshotContentBlockSchema),
    details: JsonValueSchema.optional(),
    isError: z.boolean(),
    durationMs: z.number().nonnegative().optional(),
    truncated: z.boolean().optional(),
  })
  .strict();

export const InteractionWaitingEventSchema = z
  .object({
    type: z.literal("interaction.waiting"),
    kind: z.enum(["select", "confirm", "input", "editor", "custom"]),
    title: z.string().min(1).max(500).optional(),
  })
  .strict();

export const InteractionResolvedEventSchema = z
  .object({
    type: z.literal("interaction.resolved"),
    kind: z.enum(["select", "confirm", "input", "editor", "custom"]),
    title: z.string().min(1).max(500).optional(),
  })
  .strict();

export const SessionEventSchema = z.discriminatedUnion("type", [
  SessionStateChangedEventSchema,
  SessionInfoChangedEventSchema,
  SessionNoticeEventSchema,
  SessionModelChangedEventSchema,
  SessionBranchChangedEventSchema,
  SessionContextUsageChangedEventSchema,
  AgentStartedEventSchema,
  AgentEndedEventSchema,
  AgentSettledEventSchema,
  MessageStartedEventSchema,
  MessageDeltaEventSchema,
  MessageCompletedEventSchema,
  ToolStartedEventSchema,
  ToolUpdatedEventSchema,
  ToolCompletedEventSchema,
  InteractionWaitingEventSchema,
  InteractionResolvedEventSchema,
]);

export type SessionEvent = z.infer<typeof SessionEventSchema>;
export type SessionModelChangedEvent = z.infer<typeof SessionModelChangedEventSchema>;
export type SessionBranchChangedEvent = z.infer<typeof SessionBranchChangedEventSchema>;
export type SessionContextUsageChangedEvent = z.infer<typeof SessionContextUsageChangedEventSchema>;
export type AgentStartedEvent = z.infer<typeof AgentStartedEventSchema>;
export type AgentEndedEvent = z.infer<typeof AgentEndedEventSchema>;
export type AgentSettledEvent = z.infer<typeof AgentSettledEventSchema>;
export type MessageStartedEvent = z.infer<typeof MessageStartedEventSchema>;
export type MessageDeltaEvent = z.infer<typeof MessageDeltaEventSchema>;
export type MessageCompletedEvent = z.infer<typeof MessageCompletedEventSchema>;
export type ToolStartedEvent = z.infer<typeof ToolStartedEventSchema>;
export type ToolUpdatedEvent = z.infer<typeof ToolUpdatedEventSchema>;
export type ToolCompletedEvent = z.infer<typeof ToolCompletedEventSchema>;
export type InteractionWaitingEvent = z.infer<typeof InteractionWaitingEventSchema>;
export type InteractionResolvedEvent = z.infer<typeof InteractionResolvedEventSchema>;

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
