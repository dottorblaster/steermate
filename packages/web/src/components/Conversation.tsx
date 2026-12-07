import { useMemo } from "react";

import { useSmartScroll } from "../hooks/useSmartScroll.js";
import type { ConnectionState } from "../transport/connectionManager.js";
import type { ConversationState } from "../sessions/conversation.js";
import { Message } from "./Message.js";
import { ToolExecution } from "./ToolExecution.js";

export interface ConversationProps {
  conversation: ConversationState;
  connectionState: ConnectionState;
}

export function Conversation({ conversation, connectionState }: ConversationProps) {
  const scrollKey = `${conversation.lastSequence}:${conversation.messages.length}:${conversation.tools.size}`;
  const { containerRef, follow, atBottom, onScroll, scrollToBottom } = useSmartScroll(scrollKey);
  const tools = useMemo(() => [...conversation.tools.values()], [conversation.tools]);

  if (conversation.status === "idle" || conversation.status === "loading") {
    return (
      <div className="conversation conversation--loading" aria-busy="true">
        <div className="skeleton skeleton--wide" />
        <div className="skeleton" />
        <div className="skeleton skeleton--short" />
        <p className="conversation__loading-text">Loading the session snapshot…</p>
      </div>
    );
  }

  return (
    <div className="conversation">
      {conversation.status === "recovering" ? (
        <div className="conversation__banner" role="status">
          <span className="status-dot status-dot--waiting" aria-hidden="true" />
          {conversation.error ?? "Resynchronizing the session…"}
        </div>
      ) : null}

      {connectionState !== "connected" ? (
        <div className="conversation__banner conversation__banner--muted" role="status">
          Live updates are paused while Steermate reconnects. The Pi session is unaffected.
        </div>
      ) : null}

      {conversation.notices.length > 0 ? (
        <div className="conversation__notices">
          {conversation.notices.map((notice, index) => (
            <p key={`${notice.timestamp}-${index}`} className={`notice notice--${notice.level}`}>
              {notice.message}
            </p>
          ))}
        </div>
      ) : null}

      <div
        ref={containerRef}
        className="conversation__scroll"
        onScroll={onScroll}
        aria-label="Conversation"
        tabIndex={0}
      >
        {conversation.messages.length === 0 ? (
          <div className="conversation__empty">
            <p>No messages yet.</p>
            {conversation.agentState === "running" ? <p>Pi is working on this session.</p> : null}
          </div>
        ) : (
          <div className="conversation__messages">
            {conversation.messages.map((message) => (
              <Message
                key={message.id}
                message={message}
                streaming={conversation.streaming.has(message.id)}
              />
            ))}
          </div>
        )}

        {tools.length > 0 ? (
          <section className="conversation__tools" aria-label="Tool executions">
            {tools.map((tool) => (
              <ToolExecution key={tool.id} tool={tool} />
            ))}
          </section>
        ) : null}

        {conversation.status === "error" && conversation.messages.length === 0 ? (
          <div className="conversation__empty conversation__empty--error" role="alert">
            <p>{conversation.error ?? "The session could not be synchronized."}</p>
          </div>
        ) : null}
      </div>

      {!follow || !atBottom ? (
        <button type="button" className="jump-latest" onClick={() => scrollToBottom()}>
          <span aria-hidden="true">↓</span> Latest
        </button>
      ) : null}
    </div>
  );
}
