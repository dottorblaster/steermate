import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionProjection,
} from "@earendil-works/pi-coding-agent";

export interface SentUserMessage {
  content: string;
  options?: {
    deliverAs?: "steer" | "followUp";
    expandPromptTemplates?: boolean;
  };
}

export class MockUi {
  notifications: Array<{ message: string; type: string }> = [];
  statuses = new Map<string, string | undefined>();

  notify(message: string, type: "info" | "warning" | "error" = "info"): void {
    this.notifications.push({ message, type });
  }

  setStatus(key: string, text: string | undefined): void {
    this.statuses.set(key, text);
  }
}

export class MockSessionManager {
  sessionId = "session-test";
  sessionName: string | undefined = "Test Session";
  cwd = "/tmp/pi-project";
  leafId: string | null = "leaf-1";
  projection: SessionProjection = {
    entries: [],
    messages: [],
    thinkingLevel: "off",
    model: { provider: "test-provider", modelId: "test-model" },
  };

  getSessionId(): string {
    return this.sessionId;
  }

  getSessionName(): string | undefined {
    return this.sessionName;
  }

  getCwd(): string {
    return this.cwd;
  }

  getLeafId(): string | null {
    return this.leafId;
  }

  buildSessionProjection(): SessionProjection {
    return this.projection;
  }

  getEntries() {
    return this.projection.entries.map((entry) => entry.sourceEntry);
  }
}

export class MockPi {
  readonly ui = new MockUi();
  readonly sessionManager = new MockSessionManager();
  readonly sentMessages: SentUserMessage[] = [];
  readonly api: ExtensionAPI;
  readonly handlers = new Map<string, Array<(event: unknown, ctx: ExtensionContext) => unknown>>();
  readonly commands = new Map<string, Parameters<ExtensionAPI["registerCommand"]>[1]>();
  idle = true;
  abortCount = 0;
  contextUsage:
    { tokens: number | null; contextWindow: number; percent: number | null } | undefined;
  model: unknown = {
    provider: "test-provider",
    id: "test-model",
    name: "Test Model",
  };

  constructor() {
    const context = this.createContext();

    this.api = {
      on: (event: string, handler: (event: unknown, ctx: ExtensionContext) => unknown) => {
        const handlers = this.handlers.get(event) ?? [];
        handlers.push(handler);
        this.handlers.set(event, handlers);
        return () => {
          this.handlers.set(
            event,
            (this.handlers.get(event) ?? []).filter((candidate) => candidate !== handler),
          );
        };
      },
      registerCommand: (name: string, options: Parameters<ExtensionAPI["registerCommand"]>[1]) => {
        this.commands.set(name, options);
      },
      sendUserMessage: (
        content: string,
        options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
      ) => {
        this.sentMessages.push({ content, options });
      },
      getSessionName: () => this.sessionManager.sessionName,
    } as unknown as ExtensionAPI;

    this.context = context;
  }

  readonly context: ExtensionContext;

  async emit(event: string, payload: Record<string, unknown> = {}): Promise<void> {
    const handlers = this.handlers.get(event) ?? [];

    for (const handler of handlers) {
      await handler({ type: event, ...payload }, this.createContext());
    }
  }

  async invokeCommand(args: string): Promise<void> {
    const command = this.commands.get("steermate");

    if (!command) {
      throw new Error("steermate command was not registered");
    }

    await command.handler(args, this.createContext() as ExtensionCommandContext);
  }

  setIdle(idle: boolean): void {
    this.idle = idle;
  }

  setSessionName(name: string | undefined): void {
    this.sessionManager.sessionName = name;
  }

  createContext(): ExtensionContext {
    const sessionManager = this.sessionManager;
    const ui = this.ui;

    return {
      ui,
      cwd: sessionManager.cwd,
      sessionManager,
      model: this.model,
      hasUI: true,
      mode: "tui",
      isIdle: () => this.idle,
      abort: () => {
        this.abortCount += 1;
      },
      hasPendingMessages: () => false,
      isProjectTrusted: () => true,
      signal: undefined,
      getContextUsage: () => this.contextUsage,
      shutdown: () => undefined,
      compact: () => undefined,
      getSystemPrompt: () => "",
    } as unknown as ExtensionContext;
  }
}

export function userMessage(text: string, timestamp = 1_700_000_000_000) {
  return { role: "user", content: text, timestamp };
}

export function assistantMessage(content: unknown[], timestamp = 1_700_000_000_100) {
  return {
    role: "assistant",
    content,
    api: "test",
    provider: "test-provider",
    model: "test-model",
    usage: {
      input: 1,
      output: 1,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    },
    stopReason: "stop",
    timestamp,
  };
}

export function toolResultMessage(
  toolCallId: string,
  toolName: string,
  text: string,
  timestamp = 1_700_000_000_200,
  isError = false,
) {
  return {
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text }],
    isError,
    timestamp,
  };
}

export function projectionFromMessages(messages: unknown[]): SessionProjection {
  const entries = messages.map((message, index) => {
    const timestamp =
      typeof message === "object" &&
      message !== null &&
      "timestamp" in message &&
      typeof message.timestamp === "number"
        ? message.timestamp
        : 1_700_000_000_000 + index;

    return {
      sourceEntry: {
        type: "message",
        id: `entry-${index}`,
        parentId: index === 0 ? null : `entry-${index - 1}`,
        timestamp: new Date(timestamp).toISOString(),
        message,
      },
      messages: [message],
    };
  });

  return {
    entries,
    messages,
    thinkingLevel: "off",
    model: { provider: "test-provider", modelId: "test-model" },
  } as unknown as SessionProjection;
}
