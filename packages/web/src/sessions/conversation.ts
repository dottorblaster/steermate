import type {
  BrowserResyncReason,
  BrowserStreamEvent,
  BrowserStreamIdentity,
  ContextUsage,
  JsonValue,
  SessionEvent,
  SessionInfo,
  SessionSnapshot,
  SessionState,
  SnapshotContentBlock,
  SnapshotMessage,
  SnapshotModel,
  SnapshotBranch,
} from "@steermate/protocol";

export type ConversationSyncStatus = "idle" | "loading" | "ready" | "recovering" | "error";

export type ToolStatus = "running" | "completed" | "failed" | "canceled";

export interface ToolExecutionState {
  id: string;
  name: string;
  status: ToolStatus;
  arguments?: JsonValue;
  content?: SnapshotContentBlock[];
  details?: JsonValue;
  truncated?: boolean;
  parentToolCallId?: string;
  durationMs?: number;
  startedAt: number;
  updatedAt: number;
}

export interface InteractionState {
  kind: "select" | "confirm" | "input" | "editor" | "custom";
  title?: string;
}

export interface ConversationNotice {
  level: "info" | "warning" | "error";
  message: string;
  timestamp: number;
}

export interface ConversationState {
  status: ConversationSyncStatus;
  stream?: BrowserStreamIdentity;
  session?: SessionInfo;
  branch?: SnapshotBranch;
  model?: SnapshotModel;
  thinkingLevel?: string;
  contextUsage?: ContextUsage;
  messages: SnapshotMessage[];
  tools: Map<string, ToolExecutionState>;
  streaming: Set<string>;
  agentState: SessionState;
  interaction?: InteractionState;
  notices: ConversationNotice[];
  lastSequence: number;
  error?: string;
  resyncReason?: BrowserResyncReason;
  snapshotCapturedAt?: number;
}

export function initialConversation(): ConversationState {
  return {
    status: "idle",
    messages: [],
    tools: new Map(),
    streaming: new Set(),
    agentState: "idle",
    notices: [],
    lastSequence: 0,
  };
}

export function loadingConversation(state: ConversationState): ConversationState {
  return {
    ...state,
    status: "loading",
    error: undefined,
    resyncReason: undefined,
    interaction: undefined,
  };
}

export function clearConversation(): ConversationState {
  return initialConversation();
}

export function loadSnapshot(
  snapshot: SessionSnapshot,
  stream: BrowserStreamIdentity,
): ConversationState {
  return {
    status: "ready",
    stream,
    session: { ...snapshot.session },
    branch: { ...snapshot.branch },
    model: snapshot.model ? { ...snapshot.model } : undefined,
    thinkingLevel: snapshot.thinkingLevel,
    contextUsage: snapshot.session.contextUsage ? { ...snapshot.session.contextUsage } : undefined,
    messages: snapshot.messages.map(cloneMessage),
    tools: new Map(),
    streaming: new Set(),
    agentState: snapshot.session.state,
    interaction: undefined,
    notices: [],
    lastSequence: snapshot.sequenceWatermark,
    snapshotCapturedAt: snapshot.capturedAt,
  };
}

export function beginRecovery(
  state: ConversationState,
  reason: BrowserResyncReason,
  message = "Synchronizing the live session again…",
): ConversationState {
  return {
    ...state,
    status: "recovering",
    error: message,
    resyncReason: reason,
    interaction: undefined,
  };
}

export function failConversation(state: ConversationState, message: string): ConversationState {
  return {
    ...state,
    status: "error",
    error: message,
  };
}

export function applyStreamEvent(
  state: ConversationState,
  envelope: BrowserStreamEvent,
): ConversationState {
  if (state.status !== "ready") {
    return state;
  }

  if (!state.stream) {
    return beginRecovery(state, "subscription_invalid", "The session stream is not initialized");
  }

  if (!sameStream(state.stream, envelope.stream)) {
    return beginRecovery(
      state,
      "generation_changed",
      "The session generation changed. Resynchronizing…",
    );
  }

  if (envelope.sequence <= state.lastSequence) {
    return state;
  }

  if (envelope.sequence !== state.lastSequence + 1) {
    return beginRecovery(state, "replay_gap", "The live event stream has a gap. Resynchronizing…");
  }

  return {
    ...applySessionEvent(state, envelope.event),
    lastSequence: envelope.sequence,
  };
}

export function applyReplayEvents(
  state: ConversationState,
  events: BrowserStreamEvent[],
): ConversationState {
  let next = state;

  for (const event of events) {
    next = applyStreamEvent(next, event);

    if (next.status === "recovering") {
      return next;
    }
  }

  return next;
}

export function applySessionEvent(
  state: ConversationState,
  event: SessionEvent,
): ConversationState {
  switch (event.type) {
    case "message.started": {
      const streaming = new Set(state.streaming);
      streaming.add(event.message.id);
      return {
        ...state,
        messages: upsertMessage(state.messages, event.message),
        streaming,
      };
    }

    case "message.delta":
      return {
        ...state,
        messages: applyDelta(state.messages, event),
      };

    case "message.completed": {
      const streaming = new Set(state.streaming);
      streaming.delete(event.message.id);
      return {
        ...state,
        messages: upsertMessage(state.messages, event.message),
        streaming,
      };
    }

    case "tool.started":
      return {
        ...state,
        tools: updateTool(state.tools, event.toolCallId, {
          id: event.toolCallId,
          name: event.toolName,
          status: "running",
          arguments: event.arguments,
          parentToolCallId: event.parentToolCallId,
          truncated: event.truncated,
          startedAt: Date.now(),
          updatedAt: Date.now(),
        }),
      };

    case "tool.updated": {
      const existing = state.tools.get(event.toolCallId);
      return {
        ...state,
        tools: updateTool(state.tools, event.toolCallId, {
          id: event.toolCallId,
          name: event.toolName,
          status: existing?.status === "completed" ? "completed" : "running",
          arguments: existing?.arguments,
          content: event.content ?? existing?.content,
          details: event.details ?? existing?.details,
          truncated: event.truncated ?? existing?.truncated,
          parentToolCallId: existing?.parentToolCallId,
          durationMs: existing?.durationMs,
          startedAt: existing?.startedAt ?? Date.now(),
          updatedAt: Date.now(),
        }),
      };
    }

    case "tool.completed": {
      const existing = state.tools.get(event.toolCallId);
      return {
        ...state,
        tools: updateTool(state.tools, event.toolCallId, {
          id: event.toolCallId,
          name: event.toolName,
          status: event.isError ? "failed" : "completed",
          arguments: existing?.arguments,
          content: event.content,
          details: event.details ?? existing?.details,
          truncated: event.truncated ?? existing?.truncated,
          parentToolCallId: existing?.parentToolCallId,
          durationMs: event.durationMs,
          startedAt: existing?.startedAt ?? Date.now(),
          updatedAt: Date.now(),
        }),
      };
    }

    case "session.state_changed":
      return { ...state, agentState: event.state };

    case "session.info_changed": {
      if (!state.session) {
        return state;
      }

      const session = { ...state.session };

      if (event.name) {
        session.name = event.name;
      } else {
        delete session.name;
      }

      if (event.model) {
        session.model = event.model;
      }

      if (event.modelProvider) {
        session.modelProvider = event.modelProvider;
      }

      if (event.modelId) {
        session.modelId = event.modelId;
      }

      return { ...state, session };
    }

    case "session.model_changed": {
      const model: SnapshotModel = {
        provider: event.provider,
        id: event.id,
        ...(event.name ? { name: event.name } : {}),
      };

      return {
        ...state,
        model,
        session: state.session
          ? {
              ...state.session,
              model: event.name || event.id,
              modelProvider: event.provider,
              modelId: event.id,
            }
          : undefined,
      };
    }

    case "session.branch_changed":
      return {
        ...state,
        branch: state.branch
          ? { ...state.branch, leafId: event.leafId }
          : { leafId: event.leafId, entryCount: 0 },
      };

    case "session.context_usage_changed": {
      const contextUsage = event.contextUsage ? { ...event.contextUsage } : undefined;

      return {
        ...state,
        contextUsage,
        session: state.session
          ? contextUsage
            ? { ...state.session, contextUsage }
            : withoutContextUsage(state.session)
          : undefined,
      };
    }

    case "agent.started":
      return { ...state, agentState: "running" };

    case "agent.ended":
      return state;

    case "agent.settled": {
      const tools = new Map(state.tools);

      if (event.aborted) {
        for (const [id, tool] of tools) {
          if (tool.status === "running") {
            tools.set(id, { ...tool, status: "canceled", updatedAt: Date.now() });
          }
        }
      }

      return { ...state, agentState: "idle", tools, streaming: new Set() };
    }

    case "interaction.waiting":
      return {
        ...state,
        agentState: "waiting",
        interaction: {
          kind: event.kind,
          ...(event.title ? { title: event.title } : {}),
        },
      };

    case "interaction.resolved":
      return { ...state, interaction: undefined };

    case "session.notice":
      return {
        ...state,
        notices: [
          ...state.notices.slice(-7),
          { level: event.level, message: event.message, timestamp: Date.now() },
        ],
      };
  }
}

function withoutContextUsage(session: SessionInfo): SessionInfo {
  const next = { ...session };
  delete next.contextUsage;
  return next;
}

function upsertMessage(messages: SnapshotMessage[], message: SnapshotMessage): SnapshotMessage[] {
  const index = messages.findIndex((candidate) => candidate.id === message.id);

  if (index < 0) {
    return [...messages, cloneMessage(message)];
  }

  const next = [...messages];
  next[index] = cloneMessage(message);
  return next;
}

function applyDelta(
  messages: SnapshotMessage[],
  event: Extract<SessionEvent, { type: "message.delta" }>,
): SnapshotMessage[] {
  const index = messages.findIndex((message) => message.id === event.messageId);

  if (index < 0) {
    return messages;
  }

  const message = messages[index];

  if (
    !message ||
    (message.kind !== "assistant" && message.kind !== "user" && message.kind !== "custom")
  ) {
    return messages;
  }

  if (event.block === "toolCall") {
    return messages;
  }

  const content = message.content.map((block) => ({ ...block }));
  const block = content[event.contentIndex];

  if (block?.type === "text" || block?.type === "thinking") {
    content[event.contentIndex] = {
      ...block,
      text: `${block.text}${event.delta}`,
    };
  } else {
    content[event.contentIndex] = {
      type: event.block === "thinking" ? "thinking" : "text",
      text: event.delta,
    };
  }

  const next = [...messages];
  next[index] = { ...message, content };
  return next;
}

function updateTool(
  tools: Map<string, ToolExecutionState>,
  id: string,
  tool: ToolExecutionState,
): Map<string, ToolExecutionState> {
  const next = new Map(tools);
  next.set(id, tool);
  return next;
}

function cloneMessage(message: SnapshotMessage): SnapshotMessage {
  if ("content" in message) {
    return {
      ...message,
      content: message.content.map((block) => ({ ...block })),
    };
  }

  return { ...message };
}

export function sameStream(left: BrowserStreamIdentity, right: BrowserStreamIdentity): boolean {
  return (
    left.daemonInstanceId === right.daemonInstanceId &&
    left.instanceId === right.instanceId &&
    left.sessionId === right.sessionId &&
    left.generation === right.generation
  );
}
