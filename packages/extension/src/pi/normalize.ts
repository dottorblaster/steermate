import {
  SessionSnapshotSchema,
  type JsonValue,
  type SessionInfo,
  type SessionSnapshot,
  type SnapshotContentBlock,
  type SnapshotMessage,
} from "@steermate/protocol";
import type { SessionProjection } from "@earendil-works/pi-coding-agent";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const MAX_TEXT_CHARS = 100_000;
const MAX_JSON_STRING_CHARS = 20_000;
const MAX_JSON_DEPTH = 8;
const MAX_JSON_ARRAY_ITEMS = 100;
const MAX_JSON_OBJECT_KEYS = 100;
const MAX_SNAPSHOT_BYTES = 1_500_000;
const MAX_SNAPSHOT_MESSAGES = 1_000;

export interface NormalizedContent {
  blocks: SnapshotContentBlock[];
  truncated: boolean;
}

export interface SnapshotBuildInput {
  session: SessionInfo;
  sessionManager: ExtensionContext["sessionManager"];
  sequenceWatermark: number;
  capturedAt: number;
}

export function buildSessionSnapshot(input: SnapshotBuildInput): SessionSnapshot {
  let projection: SessionProjection;

  try {
    projection = input.sessionManager.buildSessionProjection();
  } catch (error) {
    throw new Error("Failed to build the active Pi conversation projection", { cause: error });
  }

  const messages: SnapshotMessage[] = [];
  const usedIds = new Set<string>();
  let truncated = false;

  for (const projected of projection.entries) {
    const source = projected.sourceEntry;

    if (source.type === "custom_message") {
      const message = normalizeCustomMessageEntry(source, usedIds);

      if (message) {
        truncated ||= message.truncated === true;
        messages.push(message);
      }

      continue;
    }

    if (source.type === "compaction") {
      const timestamp = parseTimestamp(source.timestamp);
      const summary = truncateText(source.summary, MAX_TEXT_CHARS);
      truncated ||= summary.truncated;
      messages.push({
        kind: "compaction",
        id: uniqueId(`compaction:${timestamp}`, usedIds),
        timestamp,
        summary: summary.value,
        tokensBefore: source.tokensBefore,
        ...(summary.truncated ? { truncated: true } : {}),
      });
      continue;
    }

    if (source.type === "branch_summary") {
      const timestamp = parseTimestamp(source.timestamp);
      const summary = truncateText(source.summary, MAX_TEXT_CHARS);
      truncated ||= summary.truncated;
      messages.push({
        kind: "branchSummary",
        id: uniqueId(`branchSummary:${timestamp}`, usedIds),
        timestamp,
        summary: summary.value,
        fromId: source.fromId,
        ...(summary.truncated ? { truncated: true } : {}),
      });
      continue;
    }

    if (source.type !== "message") {
      continue;
    }

    for (const message of projected.messages) {
      const normalized = normalizeAgentMessage(message, usedIds);

      if (normalized) {
        truncated ||= normalized.truncated === true;
        messages.push(normalized);
      }
    }
  }

  const limited = limitSnapshotMessages(messages);
  truncated ||= limited.truncated;

  const leafId = input.sessionManager.getLeafId();
  const model = projection.model
    ? {
        provider: projection.model.provider,
        id: projection.model.modelId,
      }
    : undefined;

  return SessionSnapshotSchema.parse({
    session: input.session,
    branch: {
      leafId,
      entryCount: projection.entries.length,
    },
    messages: limited.messages,
    sequenceWatermark: input.sequenceWatermark,
    capturedAt: input.capturedAt,
    ...(model ? { model } : {}),
    ...(projection.thinkingLevel ? { thinkingLevel: projection.thinkingLevel } : {}),
    truncated,
  });
}

export function messageIdentity(message: unknown): string | undefined {
  if (!isRecord(message)) {
    return undefined;
  }

  const role = getString(message, "role");
  const timestamp = getFiniteNumber(message, "timestamp");

  if (!role || timestamp === undefined) {
    return undefined;
  }

  return `${role}:${timestamp}`;
}

export function normalizeAgentMessage(
  message: unknown,
  usedIds: Set<string> = new Set(),
): SnapshotMessage | undefined {
  if (!isRecord(message)) {
    return undefined;
  }

  const role = getString(message, "role");
  const timestamp = getTimestamp(message);
  const id = uniqueId(`${role ?? "message"}:${timestamp}`, usedIds);

  switch (role) {
    case "user": {
      const content = normalizeContent(message.content);
      return {
        kind: "user",
        id,
        timestamp,
        content: content.blocks,
        ...(content.truncated ? { truncated: true } : {}),
      };
    }

    case "assistant": {
      const content = normalizeContent(message.content);
      const provider = getString(message, "provider");
      const model = getString(message, "model");
      const stopReason = getString(message, "stopReason");
      const errorMessage = getString(message, "errorMessage");
      return {
        kind: "assistant",
        id,
        timestamp,
        content: content.blocks,
        ...(provider ? { provider } : {}),
        ...(model ? { model } : {}),
        ...(stopReason ? { stopReason } : {}),
        ...(errorMessage ? { errorMessage: truncateText(errorMessage, 3_900).value } : {}),
        ...(content.truncated ? { truncated: true } : {}),
      };
    }

    case "toolResult": {
      const content = normalizeContent(message.content);
      const toolCallId = getString(message, "toolCallId");
      const toolName = getString(message, "toolName");

      if (!toolCallId || !toolName) {
        return undefined;
      }

      const durationMs = getFiniteNumber(message, "durationMs");
      return {
        kind: "toolResult",
        id,
        timestamp,
        toolCallId,
        toolName,
        content: content.blocks,
        isError: getBoolean(message, "isError") ?? false,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(content.truncated ? { truncated: true } : {}),
      };
    }

    case "bashExecution": {
      const command = truncateText(getString(message, "command") ?? "", MAX_TEXT_CHARS);
      const output = truncateText(getString(message, "output") ?? "", MAX_TEXT_CHARS);
      const exitCode = getFiniteNumber(message, "exitCode");
      const truncated = command.truncated || output.truncated;
      return {
        kind: "bash",
        id,
        timestamp,
        command: command.value,
        output: output.value,
        ...(exitCode !== undefined ? { exitCode } : {}),
        cancelled: getBoolean(message, "cancelled") ?? false,
        ...(truncated ? { truncated: true } : {}),
      };
    }

    case "custom": {
      const content = normalizeContent(message.content);
      const customType = getString(message, "customType") ?? "custom";
      return {
        kind: "custom",
        id,
        timestamp,
        customType,
        display: getBoolean(message, "display") ?? false,
        content: content.blocks,
        ...(content.truncated ? { truncated: true } : {}),
      };
    }

    case "compactionSummary": {
      const summary = truncateText(getString(message, "summary") ?? "", MAX_TEXT_CHARS);
      return {
        kind: "compaction",
        id,
        timestamp,
        summary: summary.value,
        tokensBefore: getFiniteNumber(message, "tokensBefore"),
        ...(summary.truncated ? { truncated: true } : {}),
      };
    }

    case "branchSummary": {
      const summary = truncateText(getString(message, "summary") ?? "", MAX_TEXT_CHARS);
      return {
        kind: "branchSummary",
        id,
        timestamp,
        summary: summary.value,
        ...(getString(message, "fromId") ? { fromId: getString(message, "fromId") } : {}),
        ...(summary.truncated ? { truncated: true } : {}),
      };
    }

    default:
      return undefined;
  }
}

function normalizeCustomMessageEntry(
  entry: {
    content: unknown;
    customType: string;
    display: boolean;
    timestamp: string;
  },
  usedIds: Set<string>,
): SnapshotMessage | undefined {
  const timestamp = parseTimestamp(entry.timestamp);
  const content = normalizeContent(entry.content);
  return {
    kind: "custom",
    id: uniqueId(`custom:${timestamp}`, usedIds),
    timestamp,
    customType: entry.customType,
    display: entry.display,
    content: content.blocks,
    ...(content.truncated ? { truncated: true } : {}),
  };
}

export function normalizeContent(value: unknown): NormalizedContent {
  if (typeof value === "string") {
    const text = truncateText(value, MAX_TEXT_CHARS);
    return {
      blocks: [{ type: "text", text: text.value }],
      truncated: text.truncated,
    };
  }

  if (!Array.isArray(value)) {
    return { blocks: [], truncated: false };
  }

  const blocks: SnapshotContentBlock[] = [];
  let truncated = false;

  for (const block of value) {
    if (!isRecord(block)) {
      truncated = true;
      continue;
    }

    const type = getString(block, "type");

    if (type === "text") {
      const text = truncateText(getString(block, "text") ?? "", MAX_TEXT_CHARS);
      blocks.push({ type: "text", text: text.value });
      truncated ||= text.truncated;
      continue;
    }

    if (type === "thinking") {
      const text = truncateText(getString(block, "thinking") ?? "", MAX_TEXT_CHARS);
      blocks.push({ type: "thinking", text: text.value });
      truncated ||= text.truncated;
      continue;
    }

    if (type === "image") {
      const mimeType = getString(block, "mimeType");
      if (mimeType) {
        blocks.push({ type: "image", mimeType });
      } else {
        truncated = true;
      }
      continue;
    }

    if (type === "toolCall") {
      const toolCallId = getString(block, "id");
      const name = getString(block, "name");
      if (!toolCallId || !name) {
        truncated = true;
        continue;
      }

      const args = normalizeJson(block.arguments);
      truncated ||= args.truncated;
      blocks.push({
        type: "toolCall",
        toolCallId,
        name,
        arguments: args.value,
        ...(args.truncated ? { truncated: true } : {}),
      });
      continue;
    }

    truncated = true;
  }

  return { blocks, truncated };
}

export function normalizeToolOutcome(value: unknown): {
  content: SnapshotContentBlock[];
  details?: JsonValue;
  isError: boolean;
  truncated: boolean;
} {
  if (!isRecord(value)) {
    const details = normalizeJson(value);
    return {
      content: [],
      details: details.value,
      isError: false,
      truncated: details.truncated,
    };
  }

  const normalizedContent = normalizeContent(value.content);
  const details = normalizeJson(value.details);
  return {
    content: normalizedContent.blocks,
    ...(value.details !== undefined ? { details: details.value } : {}),
    isError: getBoolean(value, "isError") ?? false,
    truncated: normalizedContent.truncated || details.truncated,
  };
}

export function normalizeJson(value: unknown): { value: JsonValue; truncated: boolean } {
  const state = { truncated: false };
  const normalized = normalizeJsonValue(value, 0, new WeakSet<object>(), state);
  return { value: normalized, truncated: state.truncated };
}

function normalizeJsonValue(
  value: unknown,
  depth: number,
  seen: WeakSet<object>,
  state: { truncated: boolean },
): JsonValue {
  if (value === null || typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }

  if (typeof value === "string") {
    const text = truncateText(value, MAX_JSON_STRING_CHARS);
    state.truncated ||= text.truncated;
    return text.value;
  }

  if (value === undefined || typeof value === "function" || typeof value === "symbol") {
    state.truncated = true;
    return null;
  }

  if (typeof value === "bigint") {
    state.truncated = true;
    return value.toString();
  }

  if (typeof value !== "object") {
    state.truncated = true;
    return null;
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
    state.truncated = true;
    const bytes = value instanceof ArrayBuffer ? value.byteLength : value.byteLength;
    return `[binary ${bytes} bytes]`;
  }

  if (seen.has(value)) {
    state.truncated = true;
    return "[circular]";
  }

  if (depth >= MAX_JSON_DEPTH) {
    state.truncated = true;
    return "[max depth]";
  }

  seen.add(value);

  if (Array.isArray(value)) {
    if (value.length > MAX_JSON_ARRAY_ITEMS) {
      state.truncated = true;
    }

    const items = value
      .slice(0, MAX_JSON_ARRAY_ITEMS)
      .map((item) => normalizeJsonValue(item, depth + 1, seen, state));
    seen.delete(value);
    return items;
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);

  if (keys.length > MAX_JSON_OBJECT_KEYS) {
    state.truncated = true;
  }

  const result: Record<string, JsonValue> = {};

  for (const key of keys.slice(0, MAX_JSON_OBJECT_KEYS)) {
    result[truncateText(key, 200).value] = normalizeJsonValue(record[key], depth + 1, seen, state);
  }

  seen.delete(value);
  return result;
}

function limitSnapshotMessages(messages: SnapshotMessage[]): {
  messages: SnapshotMessage[];
  truncated: boolean;
} {
  let working = messages;
  let truncated = false;

  if (working.length > MAX_SNAPSHOT_MESSAGES) {
    working = working.slice(working.length - MAX_SNAPSHOT_MESSAGES);
    truncated = true;
  }

  while (
    working.length > 0 &&
    Buffer.byteLength(JSON.stringify(working), "utf8") > MAX_SNAPSHOT_BYTES
  ) {
    working = working.slice(1);
    truncated = true;
  }

  return { messages: working, truncated };
}

function truncateText(value: string, limit: number): { value: string; truncated: boolean } {
  if (value.length <= limit) {
    return { value, truncated: false };
  }

  return { value: `${value.slice(0, limit)}\n[truncated]`, truncated: true };
}

function uniqueId(base: string, used: Set<string>): string {
  if (!used.has(base)) {
    used.add(base);
    return base;
  }

  let suffix = 1;
  while (used.has(`${base}:${suffix}`)) {
    suffix += 1;
  }

  const id = `${base}:${suffix}`;
  used.add(id);
  return id;
}

function getTimestamp(value: Record<string, unknown>): number {
  const timestamp = getFiniteNumber(value, "timestamp");
  return timestamp ?? Date.now();
}

function parseTimestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : Date.now();
}

function getString(value: Record<string, unknown>, key: string): string | undefined {
  const field = value[key];
  return typeof field === "string" ? field : undefined;
}

function getBoolean(value: Record<string, unknown>, key: string): boolean | undefined {
  const field = value[key];
  return typeof field === "boolean" ? field : undefined;
}

function getFiniteNumber(value: Record<string, unknown>, key: string): number | undefined {
  const field = value[key];
  return typeof field === "number" && Number.isFinite(field) ? field : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
