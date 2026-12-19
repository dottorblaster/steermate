import { randomUUID } from "node:crypto";

import {
  InstanceIdSchema,
  ProtocolError,
  SessionInfoSchema,
  WireErrorCodeSchema,
  formatProtocolVersion,
  type BrowserBinding,
  type BrowserCapability,
  type Command,
  type ContextUsage,
  type SessionEvent,
  type SessionIdentity,
  type SessionInfo,
  type SessionSnapshot,
} from "@steermate/protocol";
import type {
  AgentEndEvent as PiAgentEndEvent,
  AgentSettledEvent as PiAgentSettledEvent,
  AgentStartEvent as PiAgentStartEvent,
  ContextUsage as PiContextUsage,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  MessageEndEvent as PiMessageEndEvent,
  MessageStartEvent as PiMessageStartEvent,
  MessageUpdateEvent as PiMessageUpdateEvent,
  ModelSelectEvent as PiModelSelectEvent,
  SessionInfoChangedEvent as PiSessionInfoChangedEvent,
  SessionShutdownEvent as PiSessionShutdownEvent,
  SessionStartEvent as PiSessionStartEvent,
  SessionTreeEvent as PiSessionTreeEvent,
  ToolExecutionEndEvent as PiToolExecutionEndEvent,
  ToolExecutionStartEvent as PiToolExecutionStartEvent,
  ToolExecutionUpdateEvent as PiToolExecutionUpdateEvent,
  UIPromptEndEvent as PiUIPromptEndEvent,
  UIPromptStartEvent as PiUIPromptStartEvent,
} from "@earendil-works/pi-coding-agent";

import {
  describeBrowserUrls,
  setSteermateExposeMode,
  type ExposeMode,
} from "@steermate/daemon/browser";

import {
  DaemonSupervisor,
  type DaemonSupervisorOptions,
  type DaemonSupervisorStatus,
} from "../daemon/supervisor.js";
import { nextSessionGeneration } from "./generation.js";
import {
  buildSessionSnapshot,
  messageIdentity,
  normalizeAgentMessage,
  normalizeJson,
  normalizeToolOutcome,
} from "./normalize.js";

export interface SteermatePiExtensionOptions {
  supervisorOptions?: Partial<DaemonSupervisorOptions>;
}

export interface SteermatePiExtensionStatus {
  enabled: boolean;
  shared: boolean;
  control: boolean;
  session?: SessionInfo;
  supervisor?: DaemonSupervisorStatus;
  lastError?: { code: string; message: string };
}

interface ActiveSession {
  ctx: ExtensionContext;
  session: SessionInfo;
  branchLeafId: string | null;
  agentActive: boolean;
  waitingPrompt: boolean;
}

export class SteermatePiExtension {
  private readonly pi: ExtensionAPI;
  private readonly options: SteermatePiExtensionOptions;
  private readonly instanceId = InstanceIdSchema.parse(randomUUID());
  private active: ActiveSession | undefined;
  private supervisor: DaemonSupervisor | undefined;
  private enabled = false;
  private shared = false;
  private control = false;
  private shuttingDown = false;
  private metadataSyncInFlight = false;
  private metadataSyncPending = false;
  private lastError: ProtocolError | undefined;

  constructor(pi: ExtensionAPI, options: SteermatePiExtensionOptions = {}) {
    this.pi = pi;
    this.options = options;
  }

  getStatus(): SteermatePiExtensionStatus {
    return {
      enabled: this.enabled,
      shared: this.shared,
      control: this.control,
      session: this.active ? cloneSession(this.active.session) : undefined,
      supervisor: this.supervisor?.status,
      lastError: this.lastError
        ? { code: this.lastError.code, message: this.lastError.message }
        : undefined,
    };
  }

  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    this.active = undefined;
    this.shared = false;
    this.control = false;
    this.enabled = false;

    const supervisor = this.supervisor;
    this.supervisor = undefined;

    if (supervisor) {
      await supervisor.stop();
    }

    this.shuttingDown = false;
  }

  register(): void {
    this.pi.on("session_start", (event, ctx) => {
      this.onSessionStart(event, ctx);
    });
    this.pi.on("session_shutdown", async (event, ctx) => {
      await this.onSessionShutdown(event, ctx);
    });
    this.pi.on("session_info_changed", (event, ctx) => {
      this.onSessionInfoChanged(event, ctx);
    });
    this.pi.on("session_tree", (event, ctx) => {
      this.onSessionTree(event, ctx);
    });
    this.pi.on("model_select", (event, ctx) => {
      this.onModelSelect(event, ctx);
    });
    this.pi.on("agent_start", (event, ctx) => {
      this.onAgentStart(event, ctx);
    });
    this.pi.on("agent_end", (event, ctx) => {
      this.onAgentEnd(event, ctx);
    });
    this.pi.on("agent_settled", (event, ctx) => {
      this.onAgentSettled(event, ctx);
    });
    this.pi.on("ui_prompt_start", (event, ctx) => {
      this.onUiPromptStart(event, ctx);
    });
    this.pi.on("ui_prompt_end", (event, ctx) => {
      this.onUiPromptEnd(event, ctx);
    });
    this.pi.on("message_start", (event, ctx) => {
      this.onMessageStart(event, ctx);
    });
    this.pi.on("message_update", (event, ctx) => {
      this.onMessageUpdate(event, ctx);
    });
    this.pi.on("message_end", (event, ctx) => {
      this.onMessageEnd(event, ctx);
    });
    this.pi.on("tool_execution_start", (event) => {
      this.onToolExecutionStart(event);
    });
    this.pi.on("tool_execution_update", (event) => {
      this.onToolExecutionUpdate(event);
    });
    this.pi.on("tool_execution_end", (event) => {
      this.onToolExecutionEnd(event);
    });

    this.pi.registerCommand("steermate", {
      description: "Control Steermate connectivity and session sharing",
      handler: async (args, ctx) => {
        await this.handleCommand(args, ctx);
      },
    });
  }

  private onSessionStart(event: PiSessionStartEvent, ctx: ExtensionContext): void {
    this.shuttingDown = false;
    const previous = this.active;

    if (previous) {
      this.shared = false;
      this.control = false;
      this.active = undefined;

      if (this.supervisor) {
        void this.supervisor.clearSession();
      }
    }

    const generation = nextSessionGeneration();
    const session = this.createSessionInfo(ctx, generation);
    const branchLeafId = ctx.sessionManager.getLeafId();
    this.active = {
      ctx,
      session,
      branchLeafId,
      agentActive: !ctx.isIdle(),
      waitingPrompt: false,
    };

    this.refreshState();
    this.updateStatusIndicator(ctx);

    if (
      event.reason === "reload" ||
      event.reason === "new" ||
      event.reason === "resume" ||
      event.reason === "fork"
    ) {
      this.shared = false;
      this.control = false;
    }
  }

  private async onSessionShutdown(
    _event: PiSessionShutdownEvent,
    ctx: ExtensionContext,
  ): Promise<void> {
    ctx.ui.setStatus("steermate", undefined);
    await this.shutdown();
  }

  private onSessionInfoChanged(event: PiSessionInfoChangedEvent, _ctx: ExtensionContext): void {
    const active = this.active;

    if (!active) {
      return;
    }

    if (event.name) {
      active.session.name = event.name;
    } else {
      delete active.session.name;
    }

    this.scheduleMetadataSync();
    this.sendEvent(
      event.name
        ? { type: "session.info_changed", name: event.name }
        : { type: "session.info_changed" },
    );
  }

  private onSessionTree(event: PiSessionTreeEvent, _ctx: ExtensionContext): void {
    const active = this.active;

    if (!active) {
      return;
    }

    active.session.generation = nextSessionGeneration();
    active.branchLeafId = event.newLeafId;
    active.session.lastActivityAt = Date.now();

    if (this.shared && this.supervisor) {
      void this.supervisor.updateSession(cloneSession(active.session));
    }

    this.scheduleMetadataSync();
    this.sendEvent({
      type: "session.branch_changed",
      leafId: event.newLeafId,
      previousLeafId: event.oldLeafId,
    });
  }

  private onModelSelect(event: PiModelSelectEvent, _ctx: ExtensionContext): void {
    const active = this.active;

    if (!active) {
      return;
    }

    active.session.modelProvider = event.model.provider;
    active.session.modelId = event.model.id;
    active.session.model = event.model.name || event.model.id;

    this.refreshContextUsage(active);
    this.scheduleMetadataSync();
    this.sendEvent({
      type: "session.model_changed",
      provider: event.model.provider,
      id: event.model.id,
      ...(event.model.name ? { name: event.model.name } : {}),
    });
  }

  private onAgentStart(_event: PiAgentStartEvent, _ctx: ExtensionContext): void {
    const active = this.active;

    if (!active) {
      return;
    }

    active.agentActive = true;
    active.session.lastActivityAt = Date.now();
    this.refreshState();
    this.scheduleMetadataSync();
    this.sendEvent({ type: "agent.started" });
    this.updateStatusIndicator();
  }

  private onAgentEnd(event: PiAgentEndEvent, _ctx: ExtensionContext): void {
    const active = this.active;

    if (!active) {
      return;
    }

    active.session.lastActivityAt = Date.now();
    this.scheduleMetadataSync();
    this.sendEvent({ type: "agent.ended", messageCount: event.messages.length });
  }

  private onAgentSettled(event: PiAgentSettledEvent, _ctx: ExtensionContext): void {
    const active = this.active;

    if (!active) {
      return;
    }

    active.agentActive = false;
    active.session.lastActivityAt = Date.now();
    this.refreshState();
    this.refreshContextUsage(active);
    this.scheduleMetadataSync();
    this.sendEvent({ type: "agent.settled", aborted: event.aborted });
    this.updateStatusIndicator();
  }

  private onUiPromptStart(event: PiUIPromptStartEvent, _ctx: ExtensionContext): void {
    const active = this.active;

    if (!active) {
      return;
    }

    active.waitingPrompt = true;
    this.refreshState();
    this.scheduleMetadataSync();
    this.sendEvent({
      type: "interaction.waiting",
      kind: event.kind,
      ...(event.title ? { title: event.title } : {}),
    });
    this.updateStatusIndicator();
  }

  private onUiPromptEnd(event: PiUIPromptEndEvent, _ctx: ExtensionContext): void {
    const active = this.active;

    if (!active) {
      return;
    }

    active.waitingPrompt = false;
    this.refreshState();
    this.scheduleMetadataSync();
    this.sendEvent({
      type: "interaction.resolved",
      kind: event.kind,
      ...(event.title ? { title: event.title } : {}),
    });
    this.updateStatusIndicator();
  }

  private onMessageStart(event: PiMessageStartEvent, _ctx: ExtensionContext): void {
    const active = this.active;

    if (!active) {
      return;
    }

    active.session.lastActivityAt = Date.now();
    this.scheduleMetadataSync();

    if (!this.shared) {
      return;
    }

    const message = normalizeAgentMessage(event.message);

    if (message) {
      this.sendEvent({ type: "message.started", message });
    }
  }

  private onMessageUpdate(event: PiMessageUpdateEvent, _ctx: ExtensionContext): void {
    const active = this.active;

    if (!active) {
      return;
    }

    const messageId = messageIdentity(event.message);
    const assistantEvent = event.assistantMessageEvent;

    if (!messageId) {
      return;
    }

    if (assistantEvent.type === "text_delta") {
      this.sendEvent({
        type: "message.delta",
        messageId,
        contentIndex: assistantEvent.contentIndex,
        block: "text",
        delta: assistantEvent.delta,
        replace: false,
      });
      return;
    }

    if (assistantEvent.type === "thinking_delta") {
      this.sendEvent({
        type: "message.delta",
        messageId,
        contentIndex: assistantEvent.contentIndex,
        block: "thinking",
        delta: assistantEvent.delta,
        replace: false,
      });
      return;
    }

    if (assistantEvent.type === "toolcall_delta") {
      this.sendEvent({
        type: "message.delta",
        messageId,
        contentIndex: assistantEvent.contentIndex,
        block: "toolCall",
        delta: assistantEvent.delta,
        replace: false,
      });
    }
  }

  private onMessageEnd(event: PiMessageEndEvent, _ctx: ExtensionContext): void {
    const active = this.active;

    if (!active) {
      return;
    }

    active.session.lastActivityAt = Date.now();
    this.scheduleMetadataSync();
    this.refreshContextUsage(active);

    if (!this.shared) {
      return;
    }

    const message = normalizeAgentMessage(event.message);

    if (message) {
      this.sendEvent({ type: "message.completed", message, replace: true });
    }
  }

  private onToolExecutionStart(event: PiToolExecutionStartEvent): void {
    const active = this.active;

    if (!active) {
      return;
    }

    active.session.lastActivityAt = Date.now();
    this.scheduleMetadataSync();

    if (!this.shared) {
      return;
    }

    const args = normalizeJson(event.args);
    this.sendEvent({
      type: "tool.started",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      arguments: args.value,
      ...(event.parentToolCallId ? { parentToolCallId: event.parentToolCallId } : {}),
      ...(args.truncated ? { truncated: true } : {}),
    });
  }

  private onToolExecutionUpdate(event: PiToolExecutionUpdateEvent): void {
    if (!this.active || !this.shared) {
      return;
    }

    const outcome = normalizeToolOutcome(event.partialResult);
    this.sendEvent({
      type: "tool.updated",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      content: outcome.content,
      ...(outcome.details !== undefined ? { details: outcome.details } : {}),
      ...(outcome.truncated ? { truncated: true } : {}),
    });
  }

  private onToolExecutionEnd(event: PiToolExecutionEndEvent): void {
    const active = this.active;

    if (!active) {
      return;
    }

    active.session.lastActivityAt = Date.now();
    this.scheduleMetadataSync();

    if (!this.shared) {
      return;
    }

    const outcome = normalizeToolOutcome(event.result);
    this.sendEvent({
      type: "tool.completed",
      toolCallId: event.toolCallId,
      toolName: event.toolName,
      content: outcome.content,
      ...(outcome.details !== undefined ? { details: outcome.details } : {}),
      isError: event.isError,
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      ...(outcome.truncated ? { truncated: true } : {}),
    });
  }

  private createSessionInfo(ctx: ExtensionContext, generation: number): SessionInfo {
    const now = Date.now();
    const model = ctx.model;
    const name = ctx.sessionManager.getSessionName() ?? this.pi.getSessionName();
    const contextUsage = readContextUsage(ctx);

    return SessionInfoSchema.parse({
      instanceId: this.instanceId,
      sessionId: ctx.sessionManager.getSessionId(),
      generation,
      pid: process.pid,
      cwd: ctx.sessionManager.getCwd() || ctx.cwd,
      ...(name ? { name } : {}),
      ...(model ? { model: model.name || model.id } : {}),
      ...(model ? { modelProvider: model.provider, modelId: model.id } : {}),
      state: ctx.isIdle() ? "idle" : "running",
      startedAt: now,
      lastActivityAt: now,
      ...(contextUsage ? { contextUsage } : {}),
    });
  }

  private refreshContextUsage(active: ActiveSession, emit = true): void {
    const usage = readContextUsage(active.ctx);
    const changed = !sameContextUsage(active.session.contextUsage, usage);

    if (usage) {
      active.session.contextUsage = usage;
    } else {
      delete active.session.contextUsage;
    }

    if (!changed || !emit || !this.shared) {
      return;
    }

    this.sendEvent(
      usage
        ? { type: "session.context_usage_changed", contextUsage: usage }
        : { type: "session.context_usage_changed" },
    );
  }

  private refreshState(): void {
    const active = this.active;

    if (!active) {
      return;
    }

    const nextState = active.waitingPrompt ? "waiting" : active.agentActive ? "running" : "idle";

    if (active.session.state !== nextState) {
      active.session.state = nextState;
      this.sendEvent({ type: "session.state_changed", state: nextState });
    }
  }

  private scheduleMetadataSync(): void {
    if (!this.active || !this.shared || !this.enabled || !this.supervisor) {
      return;
    }

    if (this.metadataSyncInFlight) {
      this.metadataSyncPending = true;
      return;
    }

    this.metadataSyncInFlight = true;
    void this.runMetadataSync();
  }

  private async runMetadataSync(): Promise<void> {
    try {
      do {
        this.metadataSyncPending = false;
        const active = this.active;

        if (!active || !this.shared || !this.enabled || !this.supervisor) {
          return;
        }

        await this.supervisor.updateSession(cloneSession(active.session));
      } while (this.metadataSyncPending);
    } catch (error) {
      this.lastError =
        error instanceof ProtocolError
          ? error
          : new ProtocolError("internal_error", "Metadata synchronization failed", {
              cause: error,
            });
    } finally {
      this.metadataSyncInFlight = false;
    }
  }

  private sendEvent(event: SessionEvent): boolean {
    if (!this.active || !this.shared || !this.enabled || !this.supervisor) {
      return false;
    }

    return this.supervisor.sendEvent(event);
  }

  private ensureSupervisor(): DaemonSupervisor {
    if (this.supervisor) {
      return this.supervisor;
    }

    this.supervisor = new DaemonSupervisor({
      autoStart: true,
      clientInfo: { name: "steermate-extension" },
      daemonLogLevel: "info",
      ...this.options.supervisorOptions,
      onRequest: (command) => this.handleRemoteCommand(command),
      onStateChange: (status) => {
        this.onSupervisorStateChange(status);
      },
      onError: (error) => {
        this.lastError = error;
      },
    });

    return this.supervisor;
  }

  private onSupervisorStateChange(status: DaemonSupervisorStatus): void {
    if (status.lastError) {
      const code = WireErrorCodeSchema.safeParse(status.lastError.code);

      this.lastError = new ProtocolError(
        code.success ? code.data : "internal_error",
        status.lastError.message,
      );
    } else if (status.state === "connected") {
      this.lastError = undefined;
    }

    this.updateStatusIndicator();
  }

  private async enable(): Promise<void> {
    if (this.enabled) {
      return;
    }

    const supervisor = this.ensureSupervisor();

    try {
      await supervisor.start();
      this.enabled = true;
      this.lastError = undefined;
      this.updateStatusIndicator();
    } catch (error) {
      this.supervisor = undefined;
      this.enabled = false;
      throw error;
    }
  }

  private async disable(): Promise<void> {
    this.enabled = false;
    this.shared = false;
    this.control = false;

    const supervisor = this.supervisor;
    this.supervisor = undefined;

    if (supervisor) {
      try {
        await supervisor.clearSession();
      } catch {
        this.lastError = new ProtocolError("internal_error", "Failed to unregister the session");
      }

      await supervisor.stop();
    }

    this.updateStatusIndicator();
  }

  private async setExposeMode(mode: ExposeMode): Promise<void> {
    if (process.env.STEERMATE_EXPOSE?.trim()) {
      throw new ProtocolError(
        "invalid_configuration",
        "STEERMATE_EXPOSE overrides the configuration file. Unset it to change exposure with /steermate expose.",
      );
    }

    setSteermateExposeMode(process.env, mode);
    await this.restartDaemon();
  }

  private async restartDaemon(): Promise<void> {
    const active = this.active;
    const supervisor = this.ensureSupervisor();
    const session = this.enabled && active ? cloneSession(active.session) : undefined;

    await supervisor.restart(session);

    if (session) {
      await supervisor.setSharing(this.shared, this.control);
    }

    this.lastError = undefined;
    this.updateStatusIndicator();
  }

  private async createPairingCode(
    capabilities: BrowserCapability[],
    ctx: ExtensionCommandContext,
  ): Promise<void> {
    if (!this.enabled) {
      throw new ProtocolError(
        "daemon_unavailable",
        "Steermate is not enabled. Run /steermate enable first.",
      );
    }

    const supervisor = this.supervisor;

    if (!supervisor || supervisor.stateValue !== "connected") {
      throw new ProtocolError(
        "daemon_unavailable",
        "The Steermate daemon is not connected. Try again once the extension reconnects.",
      );
    }

    const grant = await supervisor.createPairing(capabilities);
    const lines = [
      `Pairing code: ${grant.code}`,
      `Expires at: ${new Date(grant.expiresAt).toISOString()}`,
      `Capabilities: ${grant.capabilities.join(", ")}`,
    ];
    const urls = browserUrls(supervisor.status.daemon?.browser);

    if (urls[0]) {
      lines.push(`Open: ${urls[0]}`);
    }

    if (urls.length > 1) {
      lines.push(`Also: ${urls.slice(1).join(", ")}`);
    }

    if (!this.shared) {
      lines.push("No session is shared yet. Run /steermate share to make one visible.");
    }

    lines.push("Enter this code once at the Steermate sign-in screen.");

    this.lastError = undefined;
    ctx.ui.notify(lines.join("\n"), "info");
  }

  private async share(): Promise<void> {
    if (!this.enabled) {
      throw new ProtocolError("connection_closed", "Steermate is not enabled");
    }

    const active = this.active;

    if (!active) {
      throw new ProtocolError("session_not_active", "No active Pi session is available");
    }

    const supervisor = this.ensureSupervisor();
    await supervisor.start(cloneSession(active.session));
    await supervisor.setSharing(true, true);
    this.shared = true;
    this.control = true;
    this.lastError = undefined;
    this.scheduleMetadataSync();
    this.updateStatusIndicator();
  }

  private async unshare(): Promise<void> {
    this.shared = false;
    this.control = false;

    if (this.supervisor) {
      try {
        await this.supervisor.setSharing(false, false);
      } catch (error) {
        this.lastError =
          error instanceof ProtocolError
            ? error
            : new ProtocolError("internal_error", "Failed to update sharing state", {
                cause: error,
              });
      }

      await this.supervisor.clearSession();
    }

    this.updateStatusIndicator();
  }

  private handleRemoteCommand(command: Command): unknown {
    const active = this.active;

    if (this.shuttingDown || !active) {
      throw new ProtocolError("session_not_active", "No active Pi session is available");
    }

    if (!this.shared) {
      throw new ProtocolError("sharing_disabled", "The active session is not shared");
    }

    switch (command.type) {
      case "session.snapshot": {
        this.requireTarget(command.payload.target, false);
        return { snapshot: this.snapshot() };
      }

      case "session.prompt": {
        this.requireTarget(command.payload.target, true);

        if (!active.ctx.isIdle()) {
          throw new ProtocolError("agent_busy", "The agent is currently running");
        }

        this.pi.sendUserMessage(command.payload.message);
        return { status: "accepted", message: "Prompt accepted by Pi" };
      }

      case "session.steer": {
        this.requireTarget(command.payload.target, true);

        if (active.ctx.isIdle()) {
          throw new ProtocolError("agent_idle", "Steering requires a running agent");
        }

        this.pi.sendUserMessage(command.payload.message, { deliverAs: "steer" });
        return { status: "accepted", message: "Steering message queued by Pi" };
      }

      case "session.followUp": {
        this.requireTarget(command.payload.target, true);

        if (active.ctx.isIdle()) {
          throw new ProtocolError("agent_idle", "Follow-up delivery requires a running agent");
        }

        this.pi.sendUserMessage(command.payload.message, { deliverAs: "followUp" });
        return { status: "accepted", message: "Follow-up message queued by Pi" };
      }

      case "session.abort": {
        this.requireTarget(command.payload.target, true);

        if (active.ctx.isIdle()) {
          return { status: "accepted", message: "Agent is already idle" };
        }

        active.ctx.abort();
        return {
          status: "accepted",
          message: "Abort requested; the agent may not have settled yet",
        };
      }

      default:
        throw new ProtocolError(
          "command_not_available",
          `Command ${command.type} is not available to the Pi extension`,
        );
    }
  }

  private requireTarget(target: SessionIdentity, requiresControl: boolean): void {
    const active = this.active;

    if (!active) {
      throw new ProtocolError("session_not_active", "No active Pi session is available");
    }

    if (target.instanceId !== active.session.instanceId) {
      throw new ProtocolError("invalid_session_identity", "Target instance is not active");
    }

    if (target.sessionId !== active.session.sessionId) {
      throw new ProtocolError("invalid_session_identity", "Target session is not active");
    }

    if (target.generation !== active.session.generation) {
      throw new ProtocolError("stale_session_generation", "Target session generation is stale");
    }

    if (requiresControl && !this.control) {
      throw new ProtocolError("control_disabled", "Remote control is not enabled");
    }
  }

  private snapshot(): SessionSnapshot {
    const active = this.active;

    if (!active) {
      throw new ProtocolError("session_not_active", "No active Pi session is available");
    }

    this.refreshContextUsage(active, false);

    try {
      const checkpoint = this.supervisor?.currentSequence ?? 0;
      const snapshot = buildSessionSnapshot({
        session: cloneSession(active.session),
        sessionManager: active.ctx.sessionManager,
        sequenceWatermark: checkpoint,
        capturedAt: Date.now(),
      });

      if ((this.supervisor?.currentSequence ?? 0) !== checkpoint) {
        throw new Error("Event sequencing changed during snapshot capture");
      }

      return snapshot;
    } catch (error) {
      throw new ProtocolError("internal_error", "Failed to build the session snapshot", {
        cause: error,
      });
    }
  }

  private async handleCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const [command, ...params] = args.trim().split(/\s+/);
    const action = command?.toLowerCase() || "status";

    try {
      switch (action) {
        case "enable":
          await this.enable();
          ctx.ui.notify("Steermate enabled. The current session is not shared.", "info");
          break;
        case "disable":
          await this.disable();
          ctx.ui.notify("Steermate disabled.", "info");
          break;
        case "share":
          await this.share();
          ctx.ui.notify("The current Pi session is shared with Steermate.", "info");
          break;
        case "unshare":
          await this.unshare();
          ctx.ui.notify("The current Pi session is no longer shared.", "info");
          break;
        case "pair": {
          const capabilities = parsePairingCapabilities(params);

          if (!capabilities) {
            ctx.ui.notify("Usage: /steermate pair [read-only]", "warning");
            break;
          }

          await this.createPairingCode(capabilities, ctx);
          break;
        }
        case "restart": {
          await this.restartDaemon();

          const binding = formatBrowserBinding(this.supervisor?.status.daemon?.browser);

          ctx.ui.notify(
            `Steermate daemon restarted. Browser: ${binding}. Browser sessions must pair again.`,
            "info",
          );
          break;
        }
        case "expose": {
          const mode = parseExposeCommand(params);

          if (!mode) {
            ctx.ui.notify("Usage: /steermate expose [lan|off]", "warning");
            break;
          }

          await this.setExposeMode(mode);

          const urls = browserUrls(this.supervisor?.status.daemon?.browser);
          const summary = urls.length > 0 ? urls.join(", ") : "unavailable";
          const message =
            mode === "lan"
              ? `Steermate exposed on local and tailnet interfaces over plaintext HTTP. Browser: ${summary}. Browser sessions must pair again.`
              : `Steermate loopback exposure restored. Browser: ${summary}. Browser sessions must pair again.`;

          ctx.ui.notify(message, "info");
          break;
        }
        case "status":
          ctx.ui.notify(this.statusText(), "info");
          break;
        default:
          ctx.ui.notify(
            "Usage: /steermate [enable|disable|status|share|unshare|pair|expose|restart]",
            "warning",
          );
      }

      this.updateStatusIndicator(ctx);
    } catch (error) {
      const protocolError =
        error instanceof ProtocolError
          ? error
          : new ProtocolError("internal_error", "Steermate command failed", { cause: error });
      this.lastError = protocolError;
      ctx.ui.notify(`Steermate: ${protocolError.message}`, "error");
      this.updateStatusIndicator(ctx);
    }
  }

  private statusText(): string {
    const active = this.active;
    const supervisor = this.supervisor;
    const status = supervisor?.status;
    const binding = status?.daemon?.browser;
    const urls = browserUrls(binding);
    const lines = [
      `Steermate: ${this.enabled ? "enabled" : "disabled"}`,
      `Connection: ${status?.state ?? "not started"}`,
      `Daemon: ${
        status?.daemon
          ? `pid ${status.daemon.pid}, ${status.daemon.instanceId}, protocol ${formatProtocolVersion(status.daemon.protocolVersion)}`
          : "unavailable"
      }`,
      `Versions: extension ${status?.extensionVersion ?? "unknown"}, daemon ${status?.daemon?.packageVersion ?? "unknown"}`,
      `Browser: ${formatBrowserBinding(binding)}`,
      ...(urls.length > 0 ? [`Browser URLs: ${urls.join(", ")}`] : []),
      ...(urls.some(isNonLoopbackUrl)
        ? ["Exposure: reachable beyond loopback over plaintext HTTP"]
        : []),
      `Session: ${active ? `${active.session.sessionId} (generation ${active.session.generation})` : "none"}`,
      `Sharing: ${this.shared ? "shared" : "not shared"}${this.shared ? `, control ${this.control ? "on" : "off"}` : ""}`,
    ];

    if (
      status?.extensionVersion !== undefined &&
      status.daemon?.packageVersion !== undefined &&
      status.extensionVersion !== status.daemon.packageVersion
    ) {
      lines.push(
        `Version mismatch: the running daemon is ${status.daemon.packageVersion}. Run /steermate restart when it is safe to replace it for every connected Pi session.`,
      );
    }

    if (status?.state === "incompatible") {
      lines.push(
        "The running daemon uses an incompatible protocol. Stop it or run /steermate restart after confirming no other Pi session depends on it.",
      );
    }

    if (this.lastError) {
      lines.push(`Last error: ${this.lastError.code}: ${this.lastError.message}`);
    }

    return lines.join("\n");
  }

  private updateStatusIndicator(ctx?: ExtensionContext): void {
    const target = ctx ?? this.active?.ctx;

    if (!target) {
      return;
    }

    if (!this.enabled) {
      target.ui.setStatus("steermate", undefined);
      return;
    }

    const state = this.supervisor?.status.state ?? "starting";
    const sharing = this.shared ? " · shared" : "";
    target.ui.setStatus("steermate", `steermate: ${state}${sharing}`);
  }
}

function cloneSession(session: SessionInfo): SessionInfo {
  return { ...session };
}

function formatBrowserBinding(binding: BrowserBinding | undefined): string {
  if (!binding) {
    return "disabled";
  }

  const host = binding.host.includes(":") ? `[${binding.host}]` : binding.host;
  const address = `${host}:${binding.port}`;
  return binding.publicOrigin === undefined
    ? address
    : `${address} (public ${binding.publicOrigin})`;
}

function browserUrls(binding: BrowserBinding | undefined): string[] {
  if (!binding) {
    return [];
  }

  try {
    return describeBrowserUrls({
      env: process.env,
      host: binding.host,
      port: binding.port,
      publicOrigin: binding.publicOrigin,
    });
  } catch {
    const host = binding.host.includes(":") ? `[${binding.host}]` : binding.host;
    return [binding.publicOrigin ?? `http://${host}:${binding.port}`];
  }
}

function isNonLoopbackUrl(value: string): boolean {
  try {
    const hostname = new URL(value).hostname.replace(/^\[|\]$/g, "");
    return hostname !== "localhost" && hostname !== "::1" && !hostname.startsWith("127.");
  } catch {
    return false;
  }
}

function parseExposeCommand(args: string[]): ExposeMode | undefined {
  if (args.length !== 1) {
    return undefined;
  }

  const action = args[0]?.toLowerCase();

  if (action === "lan") {
    return "lan";
  }

  if (action === "off" || action === "loopback") {
    return "loopback";
  }

  return undefined;
}

function parsePairingCapabilities(args: string[]): BrowserCapability[] | undefined {
  if (args.length === 0) {
    return ["read", "control"];
  }

  if (args.length > 1) {
    return undefined;
  }

  switch (args[0]) {
    case "read":
    case "read-only":
      return ["read"];
    default:
      return undefined;
  }
}

function readContextUsage(ctx: ExtensionContext): ContextUsage | undefined {
  let usage: PiContextUsage | undefined;

  try {
    usage = ctx.getContextUsage();
  } catch {
    return undefined;
  }

  if (!usage || !Number.isFinite(usage.contextWindow) || usage.contextWindow <= 0) {
    return undefined;
  }

  const contextWindow = Math.round(usage.contextWindow);
  const tokens =
    usage.tokens === null || !Number.isFinite(usage.tokens)
      ? null
      : Math.max(0, Math.round(usage.tokens));
  const percent =
    usage.percent === null || !Number.isFinite(usage.percent)
      ? null
      : Math.min(100, Math.max(0, Math.round(usage.percent * 10) / 10));

  return { tokens, contextWindow, percent };
}

function sameContextUsage(
  left: ContextUsage | undefined,
  right: ContextUsage | undefined,
): boolean {
  return (
    left?.tokens === right?.tokens &&
    left?.contextWindow === right?.contextWindow &&
    left?.percent === right?.percent
  );
}

export default function steermate(pi: ExtensionAPI): void {
  const extension = new SteermatePiExtension(pi);
  extension.register();
}
