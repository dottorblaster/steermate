import { z } from "zod";

import {
  BrowserResyncReasonSchema,
  BrowserStreamEventSchema,
  BrowserStreamIdentitySchema,
} from "./browserEvents.js";
import { BrowserCapabilitySchema, BrowserSessionSummarySchema } from "./browserSession.js";
import { WireErrorSchema } from "./errors.js";
import { EventEnvelopeSchema } from "./events.js";
import {
  ConnectionIdSchema,
  DaemonInfoSchema,
  RequestIdSchema,
  SessionIdentitySchema,
  SessionInfoSchema,
  SequenceSchema,
  TimestampSchema,
} from "./identity.js";
import { SessionSnapshotSchema } from "./snapshot.js";

export const CommandStatusSchema = z.enum([
  "received",
  "accepted",
  "queued",
  "delivered",
  "rejected",
  "failed",
]);

export type CommandStatus = z.infer<typeof CommandStatusSchema>;

export const MAX_PROMPT_CHARS = 64_000;

export const CommandExecutionResultSchema = z
  .object({
    status: CommandStatusSchema,
    message: z.string().min(1).max(500).optional(),
  })
  .strict();

export type CommandExecutionResult = z.infer<typeof CommandExecutionResultSchema>;

export const ExtensionRegisterPayloadSchema = z
  .object({
    session: SessionInfoSchema,
  })
  .strict();

export const ExtensionRegisterResultSchema = z
  .object({
    accepted: z.literal(true),
    connectionId: ConnectionIdSchema,
  })
  .strict();

export const ExtensionUnregisterPayloadSchema = z
  .object({
    target: SessionIdentitySchema,
  })
  .strict();

export const ExtensionUnregisterResultSchema = z
  .object({
    accepted: z.literal(true),
  })
  .strict();

export const ExtensionHeartbeatPayloadSchema = z
  .object({
    target: SessionIdentitySchema,
    observedAt: TimestampSchema,
  })
  .strict();

export const ExtensionHeartbeatResultSchema = z
  .object({
    receivedAt: TimestampSchema,
  })
  .strict();

export const ExtensionSnapshotPayloadSchema = z
  .object({
    target: SessionIdentitySchema,
  })
  .strict();

export const ExtensionSnapshotResultSchema = z
  .object({
    snapshot: SessionSnapshotSchema,
  })
  .strict();

export const ExtensionEventPayloadSchema = z
  .object({
    event: EventEnvelopeSchema,
  })
  .strict();

export const ExtensionEventResultSchema = z
  .object({
    accepted: z.literal(true),
  })
  .strict();

export const ExtensionCommandResultPayloadSchema = z
  .object({
    commandRequestId: RequestIdSchema,
    status: CommandStatusSchema,
    error: WireErrorSchema.optional(),
  })
  .strict();

export const ExtensionCommandResultResultSchema = z
  .object({
    acknowledged: z.literal(true),
  })
  .strict();

export const ExtensionSetSharingPayloadSchema = z
  .object({
    target: SessionIdentitySchema,
    shared: z.boolean(),
    control: z.boolean(),
  })
  .strict();

export const ExtensionSetSharingResultSchema = z
  .object({
    accepted: z.literal(true),
    shared: z.boolean(),
    control: z.boolean(),
  })
  .strict();

export const DaemonInfoPayloadSchema = z.object({}).strict();

export const DaemonInfoResultSchema = z
  .object({
    daemon: DaemonInfoSchema,
  })
  .strict();

export const SessionsListPayloadSchema = z.object({}).strict();

export const SessionsListResultSchema = z
  .object({
    sessions: z.array(BrowserSessionSummarySchema).max(1000),
  })
  .strict();

export const SessionSubscribePayloadSchema = z
  .object({
    target: SessionIdentitySchema,
    afterSequence: SequenceSchema.optional(),
    stream: BrowserStreamIdentitySchema.optional(),
  })
  .strict();

export const BrowserReplaySchema = z
  .object({
    fromSequence: SequenceSchema,
    toSequence: SequenceSchema,
    events: z.array(BrowserStreamEventSchema).max(5000),
  })
  .strict();

export const SessionSubscribeResultSchema = z
  .object({
    subscriptionId: z.string().min(1).max(128),
    stream: BrowserStreamIdentitySchema,
    mode: z.enum(["snapshot", "replay"]),
    snapshot: SessionSnapshotSchema.optional(),
    replay: BrowserReplaySchema.optional(),
    resyncReason: BrowserResyncReasonSchema.optional(),
  })
  .strict();

export const DaemonPairingCreatePayloadSchema = z
  .object({
    capabilities: z.array(BrowserCapabilitySchema).min(1).max(2).optional(),
  })
  .strict();

export const DaemonPairingCreateResultSchema = z
  .object({
    code: z.string().min(1).max(64),
    expiresAt: TimestampSchema,
    capabilities: z.array(BrowserCapabilitySchema).min(1).max(2),
  })
  .strict();

export const SessionUnsubscribePayloadSchema = z
  .object({
    subscriptionId: z.string().min(1).max(128),
  })
  .strict();

export const SessionUnsubscribeResultSchema = z
  .object({
    unsubscribed: z.literal(true),
  })
  .strict();

export const SessionSnapshotPayloadSchema = z
  .object({
    target: SessionIdentitySchema,
  })
  .strict();

export const SessionSnapshotResultSchema = z
  .object({
    snapshot: SessionSnapshotSchema,
  })
  .strict();

export const SessionMessagePayloadSchema = z
  .object({
    target: SessionIdentitySchema,
    message: z.string().min(1).max(MAX_PROMPT_CHARS),
  })
  .strict();

export const SessionAbortPayloadSchema = z
  .object({
    target: SessionIdentitySchema,
  })
  .strict();

function defineCommand<
  const TType extends string,
  TPayload extends z.ZodType,
  TResult extends z.ZodType,
>(type: TType, payload: TPayload, result: TResult) {
  return {
    type,
    request: z
      .object({
        type: z.literal(type),
        payload,
      })
      .strict(),
    result,
  };
}

const extensionRegister = defineCommand(
  "extension.register",
  ExtensionRegisterPayloadSchema,
  ExtensionRegisterResultSchema,
);

const extensionUnregister = defineCommand(
  "extension.unregister",
  ExtensionUnregisterPayloadSchema,
  ExtensionUnregisterResultSchema,
);

const extensionHeartbeat = defineCommand(
  "extension.heartbeat",
  ExtensionHeartbeatPayloadSchema,
  ExtensionHeartbeatResultSchema,
);

const extensionSnapshot = defineCommand(
  "extension.snapshot",
  ExtensionSnapshotPayloadSchema,
  ExtensionSnapshotResultSchema,
);

const extensionEvent = defineCommand(
  "extension.event",
  ExtensionEventPayloadSchema,
  ExtensionEventResultSchema,
);

const extensionCommandResult = defineCommand(
  "extension.commandResult",
  ExtensionCommandResultPayloadSchema,
  ExtensionCommandResultResultSchema,
);

const daemonInfo = defineCommand("daemon.info", DaemonInfoPayloadSchema, DaemonInfoResultSchema);

const daemonPairingCreate = defineCommand(
  "daemon.pairing.create",
  DaemonPairingCreatePayloadSchema,
  DaemonPairingCreateResultSchema,
);

const extensionSetSharing = defineCommand(
  "extension.setSharing",
  ExtensionSetSharingPayloadSchema,
  ExtensionSetSharingResultSchema,
);

const sessionsList = defineCommand(
  "sessions.list",
  SessionsListPayloadSchema,
  SessionsListResultSchema,
);

const sessionSubscribe = defineCommand(
  "session.subscribe",
  SessionSubscribePayloadSchema,
  SessionSubscribeResultSchema,
);

const sessionUnsubscribe = defineCommand(
  "session.unsubscribe",
  SessionUnsubscribePayloadSchema,
  SessionUnsubscribeResultSchema,
);

const sessionSnapshot = defineCommand(
  "session.snapshot",
  SessionSnapshotPayloadSchema,
  SessionSnapshotResultSchema,
);

const sessionPrompt = defineCommand(
  "session.prompt",
  SessionMessagePayloadSchema,
  CommandExecutionResultSchema,
);

const sessionSteer = defineCommand(
  "session.steer",
  SessionMessagePayloadSchema,
  CommandExecutionResultSchema,
);

const sessionFollowUp = defineCommand(
  "session.followUp",
  SessionMessagePayloadSchema,
  CommandExecutionResultSchema,
);

const sessionAbort = defineCommand(
  "session.abort",
  SessionAbortPayloadSchema,
  CommandExecutionResultSchema,
);

const extensionCommandRequests = [
  extensionRegister.request,
  extensionUnregister.request,
  extensionHeartbeat.request,
  extensionSnapshot.request,
  extensionEvent.request,
  extensionCommandResult.request,
  extensionSetSharing.request,
  daemonInfo.request,
  daemonPairingCreate.request,
] as const;

const browserCommandRequests = [
  sessionsList.request,
  sessionSubscribe.request,
  sessionUnsubscribe.request,
  sessionSnapshot.request,
  sessionPrompt.request,
  sessionSteer.request,
  sessionFollowUp.request,
  sessionAbort.request,
] as const;

export const ExtensionCommandSchema = z.discriminatedUnion("type", extensionCommandRequests);
export const BrowserCommandSchema = z.discriminatedUnion("type", browserCommandRequests);

export const CommandSchema = z.discriminatedUnion("type", [
  ...extensionCommandRequests,
  ...browserCommandRequests,
]);

export type ExtensionCommand = z.infer<typeof ExtensionCommandSchema>;
export type BrowserCommand = z.infer<typeof BrowserCommandSchema>;
export type Command = z.infer<typeof CommandSchema>;

export const commandDefinitions = {
  [extensionRegister.type]: extensionRegister,
  [extensionUnregister.type]: extensionUnregister,
  [extensionHeartbeat.type]: extensionHeartbeat,
  [extensionSnapshot.type]: extensionSnapshot,
  [extensionEvent.type]: extensionEvent,
  [extensionCommandResult.type]: extensionCommandResult,
  [extensionSetSharing.type]: extensionSetSharing,
  [daemonInfo.type]: daemonInfo,
  [daemonPairingCreate.type]: daemonPairingCreate,
  [sessionsList.type]: sessionsList,
  [sessionSubscribe.type]: sessionSubscribe,
  [sessionUnsubscribe.type]: sessionUnsubscribe,
  [sessionSnapshot.type]: sessionSnapshot,
  [sessionPrompt.type]: sessionPrompt,
  [sessionSteer.type]: sessionSteer,
  [sessionFollowUp.type]: sessionFollowUp,
  [sessionAbort.type]: sessionAbort,
} as const;

export type CommandType = keyof typeof commandDefinitions;

export type CommandOfType<TType extends CommandType> = z.infer<
  (typeof commandDefinitions)[TType]["request"]
>;

export type CommandPayloadOfType<TType extends CommandType> = CommandOfType<TType>["payload"];

export type CommandResultOfType<TType extends CommandType> = z.infer<
  (typeof commandDefinitions)[TType]["result"]
>;

export function isCommandType(type: string): type is CommandType {
  return Object.hasOwn(commandDefinitions, type);
}

export function getCommandDefinition<TType extends CommandType>(
  type: TType,
): (typeof commandDefinitions)[TType] {
  return commandDefinitions[type];
}

export function parseCommandResult<TType extends CommandType>(
  type: TType,
  value: unknown,
): CommandResultOfType<TType> {
  return getCommandDefinition(type).result.parse(value) as CommandResultOfType<TType>;
}

export type SessionsListResult = z.infer<typeof SessionsListResultSchema>;
export type SessionSubscribeResult = z.infer<typeof SessionSubscribeResultSchema>;
export type SessionSnapshotResult = z.infer<typeof SessionSnapshotResultSchema>;
export type SessionUnsubscribeResult = z.infer<typeof SessionUnsubscribeResultSchema>;
