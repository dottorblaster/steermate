import type { BrowserSessionSummary } from "@steermate/protocol";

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
import type { SessionsStatus } from "../sessions/useSessionWorkspace.js";

export interface SessionListProps {
  sessions: BrowserSessionSummary[];
  selectedId?: string;
  status: SessionsStatus;
  error?: string;
  onSelect: (instanceId: string) => void;
  onRefresh: () => void;
}

export function SessionList({
  sessions,
  selectedId,
  status,
  error,
  onSelect,
  onRefresh,
}: SessionListProps) {
  return (
    <section className="session-list" aria-labelledby="sessions-title">
      <div className="session-list__header">
        <h2 id="sessions-title">Sessions</h2>
        <button
          type="button"
          className="icon-button"
          onClick={onRefresh}
          aria-label="Refresh shared sessions"
          title="Refresh sessions"
        >
          ↻
        </button>
      </div>

      {status === "loading" && sessions.length === 0 ? (
        <p className="session-list__status" role="status">
          Loading shared sessions…
        </p>
      ) : null}

      {status === "error" ? (
        <div className="session-list__error" role="alert">
          <p>{error ?? "Could not load shared sessions."}</p>
          <button type="button" className="button button--small" onClick={onRefresh}>
            Retry
          </button>
        </div>
      ) : null}

      {status !== "error" && sessions.length === 0 && status !== "loading" ? (
        <div className="session-list__empty">
          <p>No shared sessions are available.</p>
          <p>
            In Pi, run <code>/steermate share</code> to expose the current session to this browser.
          </p>
        </div>
      ) : null}

      <ul className="session-list__items">
        {sessions.map((session) => {
          const active = session.instanceId === selectedId;
          const context = formatContextPercent(session.contextUsage);
          return (
            <li key={session.instanceId}>
              <button
                type="button"
                className={classNames("session-item", active && "session-item--active")}
                aria-current={active ? "page" : undefined}
                onClick={() => onSelect(session.instanceId)}
              >
                <span className="session-item__title">{sessionTitle(session)}</span>
                <span className="session-item__repo">{repoName(session.cwd)}</span>
                <span className="session-item__meta">
                  <span className={`state state--${sessionStateTone(session.state)}`}>
                    <span className="state__dot" aria-hidden="true" />
                    {sessionStateLabel(session.state)}
                  </span>
                  <span>{formatRelativeTime(session.lastActivityAt)}</span>
                </span>
                <span className="session-item__model">
                  {session.model ?? "model unavailable"}
                  {context ? (
                    <span
                      className={classNames(
                        "context-usage",
                        `context-usage--${contextUsageTone(session.contextUsage)}`,
                      )}
                      title={contextUsageTitle(session.contextUsage)}
                    >
                      {" · ctx "}
                      {context}
                    </span>
                  ) : null}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
