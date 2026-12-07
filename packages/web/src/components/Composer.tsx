import { useRef, useState, type KeyboardEvent } from "react";

import type { CommandExecutionResult, SessionState } from "@steermate/protocol";

import { isSteermateError, readableError } from "../lib/errors.js";

export interface ComposerProps {
  draft: string;
  onDraftChange: (value: string) => void;
  agentState: SessionState;
  connected: boolean;
  controlAllowed: boolean;
  disabledReason?: string;
  onSend: (message: string) => Promise<CommandExecutionResult>;
  onSteer: (message: string) => Promise<CommandExecutionResult>;
  onFollowUp: (message: string) => Promise<CommandExecutionResult>;
  onAbort: () => Promise<CommandExecutionResult>;
}

type Action = "send" | "steer" | "queue" | "abort";

const ACTION_LABELS: Record<Action, string> = {
  send: "Send",
  steer: "Steer",
  queue: "Queue",
  abort: "Stop",
};

export function Composer({
  draft,
  onDraftChange,
  agentState,
  connected,
  controlAllowed,
  disabledReason,
  onSend,
  onSteer,
  onFollowUp,
  onAbort,
}: ComposerProps) {
  const [pending, setPending] = useState<Action | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [accepted, setAccepted] = useState<string | undefined>();
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const running = agentState === "running" || agentState === "waiting";
  const disabled = !connected || !controlAllowed || pending !== undefined;
  const canSubmit = draft.trim().length > 0 && !disabled;

  const run = async (action: Action) => {
    if (pending) {
      return;
    }

    if (action !== "abort" && draft.trim().length === 0) {
      return;
    }

    setPending(action);
    setError(undefined);
    setAccepted(undefined);

    try {
      const message = draft.trim();
      const result =
        action === "send"
          ? await onSend(message)
          : action === "steer"
            ? await onSteer(message)
            : action === "queue"
              ? await onFollowUp(message)
              : await onAbort();

      if (result.status === "rejected" || result.status === "failed") {
        setError(result.message ?? "Pi rejected the command.");
        return;
      }

      setAccepted(acceptanceText(action, result));
      if (action !== "abort" && draftRef.current === message) {
        onDraftChange("");
      }
    } catch (cause) {
      if (isSteermateError(cause) && cause.uncertain) {
        setError(
          "The command timed out before Steermate received a result. It may have been applied. Review the conversation before resending.",
        );
      } else {
        setError(readableError(cause));
      }
    } finally {
      setPending(undefined);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
      return;
    }

    event.preventDefault();

    if (running) {
      if (canSubmit) {
        void run("steer");
      }
    } else if (canSubmit) {
      void run("send");
    }
  };

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
      }}
      aria-label="Message composer"
    >
      <div className="composer__input-row">
        <textarea
          className="composer__input"
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={onKeyDown}
          placeholder={composerPlaceholder(connected, controlAllowed, agentState, disabledReason)}
          rows={2}
          disabled={!connected || !controlAllowed}
          aria-label="Message Pi"
          aria-describedby={error ? "composer-error" : "composer-hint"}
        />
        <div className="composer__actions">
          {running ? (
            <>
              <button
                type="button"
                className="button button--primary"
                onClick={() => void run("steer")}
                disabled={!canSubmit}
              >
                {pending === "steer" ? "Steering…" : ACTION_LABELS.steer}
              </button>
              <button
                type="button"
                className="button"
                onClick={() => void run("queue")}
                disabled={!canSubmit}
              >
                {pending === "queue" ? "Queueing…" : ACTION_LABELS.queue}
              </button>
              <button
                type="button"
                className="button button--danger"
                onClick={() => void run("abort")}
                disabled={disabled}
              >
                {pending === "abort" ? "Stopping…" : ACTION_LABELS.abort}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="button button--primary"
              onClick={() => void run("send")}
              disabled={!canSubmit}
            >
              {pending === "send" ? "Sending…" : ACTION_LABELS.send}
            </button>
          )}
        </div>
      </div>

      <div className="composer__footer">
        <p id="composer-hint" className="composer__hint">
          {composerHint(connected, controlAllowed, running)}
        </p>
        {accepted ? (
          <p className="composer__accepted" role="status">
            {accepted}
          </p>
        ) : null}
        {error ? (
          <p id="composer-error" className="form-error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </form>
  );
}

function composerPlaceholder(
  connected: boolean,
  controlAllowed: boolean,
  agentState: SessionState,
  disabledReason: string | undefined,
): string {
  if (!connected) {
    return "Reconnect to send a message…";
  }

  if (!controlAllowed) {
    return "This browser has read-only access";
  }

  if (disabledReason) {
    return disabledReason;
  }

  return agentState === "running" || agentState === "waiting"
    ? "Steer the current run, or queue a follow-up…"
    : "Message Pi…";
}

function composerHint(connected: boolean, controlAllowed: boolean, running: boolean): string {
  if (!connected) {
    return "Commands are disabled while the browser is disconnected.";
  }

  if (!controlAllowed) {
    return "Read-only access. Share with control enabled in Pi to steer.";
  }

  return running
    ? "Enter steers · Shift+Enter newline · Queue waits for the next turn"
    : "Enter sends · Shift+Enter newline";
}

function acceptanceText(action: Action, result: CommandExecutionResult): string {
  switch (action) {
    case "send":
      return result.status === "accepted" ? "Prompt accepted by Pi." : "Prompt queued.";
    case "steer":
      return "Steering message accepted.";
    case "queue":
      return "Follow-up queued.";
    case "abort":
      return "Abort requested. Pi may still be settling.";
  }
}
