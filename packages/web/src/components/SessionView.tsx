import type { BrowserSessionSummary, CommandExecutionResult } from "@steermate/protocol";

import {
  classNames,
  contextUsageTone,
  contextUsageTitle,
  formatContextPercent,
  formatRelativeTime,
  repoName,
  sessionStateLabel,
  sessionStateTone,
  sessionTitle,
} from "../lib/format.js";
import type { ConversationState } from "../sessions/conversation.js";
import type { ConnectionState } from "../transport/connectionManager.js";
import { Composer } from "./Composer.js";
import { ConnectionStatus } from "./ConnectionStatus.js";
import { Conversation } from "./Conversation.js";
import { EmptyState } from "./EmptyState.js";

export interface SessionViewProps {
  session?: BrowserSessionSummary;
  missing: boolean;
  sessionsLoading: boolean;
  conversation: ConversationState;
  connectionState: ConnectionState;
  connectionError?: string;
  controlAllowed: boolean;
  draft: string;
  onDraftChange: (value: string) => void;
  onBack: () => void;
  onSend: (message: string) => Promise<CommandExecutionResult>;
  onSteer: (message: string) => Promise<CommandExecutionResult>;
  onFollowUp: (message: string) => Promise<CommandExecutionResult>;
  onAbort: () => Promise<CommandExecutionResult>;
  notice?: { level: "info" | "warning" | "error"; message: string };
}

export function SessionView({
  session,
  missing,
  sessionsLoading,
  conversation,
  connectionState,
  connectionError,
  controlAllowed,
  draft,
  onDraftChange,
  onBack,
  onSend,
  onSteer,
  onFollowUp,
  onAbort,
  notice,
}: SessionViewProps) {
  if (!session) {
    return (
      <div className="session-view session-view--empty">
        <button type="button" className="back-button" onClick={onBack}>
          <span aria-hidden="true">←</span> Sessions
        </button>
        {sessionsLoading ? (
          <EmptyState eyebrow="Session" title="Loading session…">
            <p>The shared session list is being refreshed.</p>
          </EmptyState>
        ) : missing ? (
          <EmptyState eyebrow="Session unavailable" title="This session is no longer shared.">
            <p>
              Return to the session list. The Pi process may have exited, unshared the session, or
              replaced its active generation.
            </p>
            <button type="button" className="button" onClick={onBack}>
              Back to sessions
            </button>
          </EmptyState>
        ) : (
          <EmptyState eyebrow="Steermate" title="Select a shared session">
            <p>Choose a session from the list to read and steer it.</p>
          </EmptyState>
        )}
      </div>
    );
  }

  const agentState = conversation.agentState;
  const lazyReady = conversation.status === "ready";
  const composerConnected = connectionState === "connected" && lazyReady;
  const liveContextUsage =
    conversation.session?.instanceId === session.instanceId &&
    conversation.session.sessionId === session.sessionId
      ? conversation.contextUsage
      : undefined;
  const contextUsage = liveContextUsage ?? session.contextUsage;
  const context = formatContextPercent(contextUsage);

  return (
    <div className="session-view">
      <header className="session-view__header">
        <button type="button" className="back-button" onClick={onBack}>
          <span aria-hidden="true">←</span> Sessions
        </button>
        <div className="session-view__title-row">
          <div className="session-view__identity">
            <h1>{sessionTitle(session)}</h1>
            <p className="session-view__cwd">
              {repoName(session.cwd)}
              <span aria-hidden="true"> · </span>
              <code>{session.cwd}</code>
            </p>
          </div>
          <div className="session-view__status">
            <span className={classNames("state", `state--${sessionStateTone(agentState)}`)}>
              <span className="state__dot" aria-hidden="true" />
              {sessionStateLabel(agentState)}
            </span>
            <ConnectionStatus state={connectionState} error={connectionError} />
          </div>
        </div>
        <div className="session-view__meta">
          <span>{session.model ?? "model unavailable"}</span>
          {session.modelProvider ? <span>{session.modelProvider}</span> : null}
          {context ? (
            <span
              className={classNames(
                "context-usage",
                `context-usage--${contextUsageTone(contextUsage)}`,
              )}
              title={contextUsageTitle(contextUsage)}
            >
              <span>context</span>
              <span className="context-usage__bar" aria-hidden="true">
                <span
                  className="context-usage__fill"
                  style={{ width: `${contextUsage?.percent ?? 0}%` }}
                />
              </span>
              <span className="context-usage__value">{context}</span>
            </span>
          ) : null}
          <span>active {formatRelativeTime(session.lastActivityAt)}</span>
          {!controlAllowed ? <span className="read-only-badge">Read only</span> : null}
        </div>
        {conversation.interaction ? (
          <div className="session-view__interaction" role="status">
            Pi is waiting for a local response
            {conversation.interaction.title ? `: ${conversation.interaction.title}` : "."}
          </div>
        ) : null}
        {notice ? (
          <p className={`notice notice--${notice.level}`} role="status">
            {notice.message}
          </p>
        ) : null}
      </header>

      <Conversation conversation={conversation} connectionState={connectionState} />

      {controlAllowed ? (
        conversation.status === "ready" || conversation.status === "recovering" ? (
          <Composer
            draft={draft}
            onDraftChange={onDraftChange}
            agentState={agentState}
            connected={composerConnected}
            controlAllowed={controlAllowed}
            disabledReason={
              conversation.status === "recovering"
                ? "Synchronizing the session before accepting commands…"
                : undefined
            }
            onSend={onSend}
            onSteer={onSteer}
            onFollowUp={onFollowUp}
            onAbort={onAbort}
          />
        ) : (
          <div className="composer composer--disabled" role="note">
            Commands become available when the session snapshot is synchronized.
          </div>
        )
      ) : (
        <div className="composer composer--readonly" role="note">
          This browser has read-only access. Sharing with control enabled in Pi is required to send
          prompts, steer, queue follow-ups, or stop the agent.
        </div>
      )}
    </div>
  );
}
