import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type {
  BrowserCommand,
  BrowserNoticeMessage,
  BrowserResyncRequiredMessage,
  BrowserSessionEventMessage,
  BrowserSessionSummary,
  CommandExecutionResult,
  SessionSubscribeResult,
} from "@steermate/protocol";

import type { AuthClient } from "../auth/authClient.js";
import { readableError, SteermateError } from "../lib/errors.js";
import { sessionTarget } from "../lib/format.js";
import type { ConnectionState } from "../transport/connectionManager.js";
import { SteermateConnection } from "../transport/connectionManager.js";
import {
  applyReplayEvents,
  applyStreamEvent,
  beginRecovery,
  clearConversation,
  failConversation,
  initialConversation,
  loadSnapshot,
  loadingConversation,
  type ConversationState,
} from "./conversation.js";

export type SessionsStatus = "idle" | "loading" | "ready" | "error";

const SUBSCRIBE_TIMEOUT_MS = 30_000;
const MAX_SUBSCRIBE_TIMEOUT_RECOVERIES = 1;

interface StoredSubscription {
  id: string;
  sessionKey: string;
  stream: NonNullable<ConversationState["stream"]>;
  cursor: number;
}

export interface SessionWorkspaceOptions {
  enabled: boolean;
  selectedId?: string;
  authClient: AuthClient;
  onAuthRequired: () => void;
}

export interface SessionWorkspace {
  connectionState: ConnectionState;
  connectionError?: string;
  sessions: BrowserSessionSummary[];
  sessionsStatus: SessionsStatus;
  sessionsError?: string;
  selectedSession?: BrowserSessionSummary;
  selectedMissing: boolean;
  conversation: ConversationState;
  notice?: BrowserNoticeMessage;
  refreshSessions: () => Promise<void>;
  sendPrompt: (message: string) => Promise<CommandExecutionResult>;
  steer: (message: string) => Promise<CommandExecutionResult>;
  followUp: (message: string) => Promise<CommandExecutionResult>;
  abort: () => Promise<CommandExecutionResult>;
}

export function useSessionWorkspace({
  enabled,
  selectedId,
  authClient,
  onAuthRequired,
}: SessionWorkspaceOptions): SessionWorkspace {
  const [connectionState, setConnectionState] = useState<ConnectionState>(
    enabled ? "connecting" : "stopped",
  );
  const [connectionError, setConnectionError] = useState<string | undefined>();
  const [sessions, setSessions] = useState<BrowserSessionSummary[]>([]);
  const [sessionsStatus, setSessionsStatus] = useState<SessionsStatus>("idle");
  const [sessionsError, setSessionsError] = useState<string | undefined>();
  const [conversation, setConversationState] = useState<ConversationState>(initialConversation);
  const [notice, setNotice] = useState<BrowserNoticeMessage | undefined>();
  const [subscriptionNonce, setSubscriptionNonce] = useState(0);
  const managerRef = useRef<SteermateConnection | undefined>(undefined);
  const conversationRef = useRef<ConversationState>(initialConversation());
  const sessionsRef = useRef<BrowserSessionSummary[]>([]);
  const selectedIdRef = useRef(selectedId);
  const selectedSessionRef = useRef<BrowserSessionSummary | undefined>(undefined);
  const subscriptionRef = useRef<StoredSubscription | undefined>(undefined);
  const forceFreshRef = useRef(false);
  const requestTokenRef = useRef(0);
  const timeoutRecoveryRef = useRef<{ key?: string; count: number }>({ count: 0 });
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const refreshRequestRef = useRef(0);
  const onAuthRequiredRef = useRef(onAuthRequired);
  const refreshRef = useRef<() => Promise<void>>(async () => undefined);

  selectedIdRef.current = selectedId;
  onAuthRequiredRef.current = onAuthRequired;

  const replaceConversation = useCallback((next: ConversationState) => {
    conversationRef.current = next;
    setConversationState(next);
  }, []);

  const selectedSession = useMemo(
    () => sessions.find((session) => session.instanceId === selectedId),
    [sessions, selectedId],
  );
  selectedSessionRef.current = selectedSession;
  const selectedKey = selectedSession
    ? `${selectedSession.instanceId}:${selectedSession.generation}`
    : undefined;

  const refreshSessions = useCallback(async () => {
    const manager = managerRef.current;

    if (!manager || manager.state !== "connected") {
      return;
    }

    const request = ++refreshRequestRef.current;
    const hasSessions = sessionsRef.current.length > 0;

    if (!hasSessions) {
      setSessionsStatus("loading");
    }

    setSessionsError(undefined);

    try {
      const result = await manager.request({ type: "sessions.list", payload: {} } as const);

      if (request !== refreshRequestRef.current) {
        return;
      }

      const sorted = [...result.sessions].sort((left, right) => {
        if (left.lastActivityAt !== right.lastActivityAt) {
          return right.lastActivityAt - left.lastActivityAt;
        }

        return left.instanceId.localeCompare(right.instanceId);
      });
      sessionsRef.current = sorted;
      setSessions(sorted);
      setSessionsStatus("ready");
    } catch (error) {
      if (request !== refreshRequestRef.current) {
        return;
      }

      if (error instanceof SteermateError && error.code === "not_authenticated") {
        onAuthRequiredRef.current();
        return;
      }

      setSessionsStatus("error");
      setSessionsError(readableError(error));
    }
  }, []);

  refreshRef.current = refreshSessions;

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) {
      return;
    }

    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = undefined;
      void refreshRef.current();
    }, 180);
  }, []);

  const handleEvent = useCallback(
    (message: BrowserSessionEventMessage) => {
      const subscription = subscriptionRef.current;

      if (!subscription || subscription.id !== message.subscriptionId) {
        return;
      }

      const previous = conversationRef.current;
      const next = applyStreamEvent(previous, {
        stream: message.stream,
        sequence: message.sequence,
        timestamp: message.timestamp,
        event: message.event,
      });

      if (next === previous) {
        return;
      }

      replaceConversation(next);

      if (next.status === "recovering") {
        forceFreshRef.current = true;
        setSubscriptionNonce((value) => value + 1);
        return;
      }

      subscription.cursor = Math.max(subscription.cursor, message.sequence);

      if (
        message.event.type === "session.state_changed" ||
        message.event.type === "session.info_changed" ||
        message.event.type === "session.model_changed" ||
        message.event.type === "session.context_usage_changed" ||
        message.event.type === "agent.started" ||
        message.event.type === "agent.settled"
      ) {
        scheduleRefresh();
      }
    },
    [replaceConversation, scheduleRefresh],
  );

  const handleResync = useCallback(
    (message: BrowserResyncRequiredMessage) => {
      const subscription = subscriptionRef.current;

      if (message.subscriptionId && subscription?.id !== message.subscriptionId) {
        return;
      }

      if (!selectedSessionRef.current) {
        return;
      }

      if (message.reason === "sharing_revoked" || message.reason === "session_changed") {
        subscriptionRef.current = undefined;
        replaceConversation(
          failConversation(
            clearConversation(),
            message.reason === "sharing_revoked"
              ? "Sharing was revoked for this session."
              : "This session is no longer available.",
          ),
        );
        scheduleRefresh();
        return;
      }

      replaceConversation(
        beginRecovery(
          conversationRef.current,
          message.reason,
          message.message ?? "Resynchronizing this session…",
        ),
      );
      forceFreshRef.current = true;
      setSubscriptionNonce((value) => value + 1);
      scheduleRefresh();
    },
    [replaceConversation, scheduleRefresh],
  );

  const handleNotice = useCallback((message: BrowserNoticeMessage) => {
    setNotice(message);

    if (message.code === "authentication_revoked") {
      onAuthRequiredRef.current();
    }

    if (message.code === "slow_consumer" || message.code === "daemon_shutdown") {
      setConnectionError(message.message);
    }
  }, []);

  const eventRef = useRef(handleEvent);
  const resyncRef = useRef(handleResync);
  const noticeRef = useRef(handleNotice);
  eventRef.current = handleEvent;
  resyncRef.current = handleResync;
  noticeRef.current = handleNotice;

  useEffect(() => {
    if (!enabled) {
      setConnectionState("stopped");
      return;
    }

    const manager = new SteermateConnection({
      checkAuth: async () => authClient.checkSession().catch(() => undefined),
      onState: (state, error) => {
        setConnectionState(state);

        if (error) {
          setConnectionError(readableError(error));
        } else if (state === "connected") {
          setConnectionError(undefined);
        }

        if (state === "auth_required") {
          onAuthRequiredRef.current();
        }
      },
      onConnected: () => {
        void refreshRef.current();
      },
      onEvent: (message) => eventRef.current(message),
      onResync: (message) => resyncRef.current(message),
      onNotice: (message) => noticeRef.current(message),
      onAuthRequired: () => onAuthRequiredRef.current(),
    });

    managerRef.current = manager;
    manager.start();

    return () => {
      managerRef.current = undefined;
      manager.stop();
      setConnectionState("stopped");
      subscriptionRef.current = undefined;
      forceFreshRef.current = false;
      requestTokenRef.current += 1;

      if (refreshTimerRef.current) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = undefined;
      }
    };
  }, [enabled, authClient]);

  useEffect(() => {
    if (!selectedId || sessionsStatus !== "ready" || selectedSession) {
      return;
    }

    subscriptionRef.current = undefined;
    replaceConversation(clearConversation());
  }, [selectedId, selectedSession, sessionsStatus, replaceConversation]);

  useEffect(() => {
    const selected = selectedSessionRef.current;

    if (connectionState !== "connected" || !selected) {
      return;
    }

    const manager = managerRef.current;

    if (!manager) {
      return;
    }

    const key = `${selected.instanceId}:${selected.generation}`;

    if (timeoutRecoveryRef.current.key !== key) {
      timeoutRecoveryRef.current = { key, count: 0 };
    }

    const existing = subscriptionRef.current;
    const forceFresh = forceFreshRef.current;
    forceFreshRef.current = false;
    const token = ++requestTokenRef.current;
    let cancelled = false;

    if (existing && existing.sessionKey !== key) {
      subscriptionRef.current = undefined;
    }

    const previousConversation = conversationRef.current;
    const canReplay = !forceFresh && previousConversation.status === "ready";
    const current = subscriptionRef.current;

    if (!current || forceFresh) {
      replaceConversation(
        loadingConversation(
          current && current.sessionKey === key ? conversationRef.current : clearConversation(),
        ),
      );
    } else {
      replaceConversation({
        ...conversationRef.current,
        status: "recovering",
        error: "Restoring live updates…",
        resyncReason: undefined,
      });
    }

    const target = sessionTarget(selected);

    const freshSubscribe = async (): Promise<SessionSubscribeResult> =>
      manager.request(
        {
          type: "session.subscribe",
          payload: { target },
        } as const,
        { timeoutMs: SUBSCRIBE_TIMEOUT_MS },
      );

    const discardSubscription = (subscriptionId: string) => {
      void manager
        .request({
          type: "session.unsubscribe",
          payload: { subscriptionId },
        } as const)
        .catch(() => undefined);
    };

    const run = async () => {
      try {
        let result: SessionSubscribeResult;
        const restore = subscriptionRef.current;

        if (restore && restore.sessionKey === key && !forceFresh) {
          try {
            result = await manager.request(
              {
                type: "session.subscribe",
                payload: {
                  target,
                  afterSequence: restore.cursor,
                  stream: restore.stream,
                },
              } as const,
              { timeoutMs: SUBSCRIBE_TIMEOUT_MS },
            );
          } catch (error) {
            if (
              error instanceof SteermateError &&
              (error.code === "replay_gap" ||
                error.code === "resync_required" ||
                error.code === "subscription_invalid" ||
                error.code === "subscription_not_found")
            ) {
              result = await freshSubscribe();
            } else {
              throw error;
            }
          }
        } else {
          result = await freshSubscribe();
        }

        if (cancelled || token !== requestTokenRef.current) {
          discardSubscription(result.subscriptionId);
          return;
        }

        if (result.mode === "replay" && result.replay && canReplay) {
          let next = applyReplayEvents(previousConversation, result.replay.events);

          if (next.status === "recovering") {
            discardSubscription(result.subscriptionId);
            const fresh = await freshSubscribe();

            if (cancelled || token !== requestTokenRef.current) {
              discardSubscription(fresh.subscriptionId);
              return;
            }

            if (fresh.mode !== "snapshot" || !fresh.snapshot) {
              throw new SteermateError(
                "resync_required",
                "The daemon could not provide a fresh snapshot",
              );
            }

            try {
              validateSnapshot(fresh.snapshot, selected);
            } catch (error) {
              discardSubscription(fresh.subscriptionId);
              throw error;
            }

            next = loadSnapshot(fresh.snapshot, fresh.stream);
            replaceConversation(next);
            subscriptionRef.current = {
              id: fresh.subscriptionId,
              sessionKey: key,
              stream: fresh.stream,
              cursor: fresh.snapshot.sequenceWatermark,
            };
            return;
          }

          timeoutRecoveryRef.current = { key, count: 0 };
          replaceConversation(next);
          subscriptionRef.current = {
            id: result.subscriptionId,
            sessionKey: key,
            stream: result.stream,
            cursor:
              result.replay.events[result.replay.events.length - 1]?.sequence ??
              restore?.cursor ??
              0,
          };
          return;
        }

        if (result.mode !== "snapshot" || !result.snapshot) {
          discardSubscription(result.subscriptionId);
          throw new SteermateError("resync_required", "The daemon did not provide a snapshot");
        }

        try {
          validateSnapshot(result.snapshot, selected);
        } catch (error) {
          discardSubscription(result.subscriptionId);
          throw error;
        }

        timeoutRecoveryRef.current = { key, count: 0 };
        replaceConversation(loadSnapshot(result.snapshot, result.stream));
        subscriptionRef.current = {
          id: result.subscriptionId,
          sessionKey: key,
          stream: result.stream,
          cursor: result.snapshot.sequenceWatermark,
        };
      } catch (error) {
        if (cancelled || token !== requestTokenRef.current) {
          return;
        }

        if (error instanceof SteermateError && error.code === "not_authenticated") {
          onAuthRequiredRef.current();
          return;
        }

        if (error instanceof SteermateError && error.code === "request_timeout") {
          const recovery = timeoutRecoveryRef.current;

          if (recovery.key !== key) {
            recovery.key = key;
            recovery.count = 0;
          }

          if (recovery.count < MAX_SUBSCRIBE_TIMEOUT_RECOVERIES) {
            recovery.count += 1;
            replaceConversation({
              ...conversationRef.current,
              status: "recovering",
              error: "The session took too long to load. Reconnecting…",
            });
            manager.reconnect();
            return;
          }
        }

        replaceConversation(failConversation(conversationRef.current, readableError(error)));
      }
    };

    void run();

    return () => {
      cancelled = true;
      requestTokenRef.current += 1;
      const subscription = subscriptionRef.current;

      if (subscription && managerRef.current?.state === "connected") {
        void managerRef.current
          .request({
            type: "session.unsubscribe",
            payload: { subscriptionId: subscription.id },
          } as const)
          .catch(() => undefined);
      }
    };
  }, [connectionState, selectedKey, subscriptionNonce, replaceConversation]);

  const runCommand = useCallback(
    async (command: BrowserCommand) => {
      const manager = managerRef.current;

      if (!manager || manager.state !== "connected") {
        throw new SteermateError("connection_closed", "Steermate is not connected");
      }

      try {
        return await manager.request(command);
      } catch (error) {
        if (
          error instanceof SteermateError &&
          (error.code === "stale_session_generation" ||
            error.code === "sharing_disabled" ||
            error.code === "control_disabled" ||
            error.code === "not_authorized")
        ) {
          scheduleRefresh();
        }

        throw error;
      }
    },
    [scheduleRefresh],
  );

  const currentTarget = useCallback(() => {
    const selected = selectedSessionRef.current;

    if (!selected) {
      throw new SteermateError("session_not_active", "No session is selected");
    }

    return sessionTarget(selected);
  }, []);

  const sendPrompt = useCallback(
    async (message: string) => {
      return (await runCommand({
        type: "session.prompt",
        payload: { target: currentTarget(), message },
      } as const)) as CommandExecutionResult;
    },
    [currentTarget, runCommand],
  );

  const steer = useCallback(
    async (message: string) => {
      return (await runCommand({
        type: "session.steer",
        payload: { target: currentTarget(), message },
      } as const)) as CommandExecutionResult;
    },
    [currentTarget, runCommand],
  );

  const followUp = useCallback(
    async (message: string) => {
      return (await runCommand({
        type: "session.followUp",
        payload: { target: currentTarget(), message },
      } as const)) as CommandExecutionResult;
    },
    [currentTarget, runCommand],
  );

  const abort = useCallback(async () => {
    return (await runCommand({
      type: "session.abort",
      payload: { target: currentTarget() },
    } as const)) as CommandExecutionResult;
  }, [currentTarget, runCommand]);

  return {
    connectionState,
    connectionError,
    sessions,
    sessionsStatus,
    sessionsError,
    selectedSession,
    selectedMissing: Boolean(selectedId && sessionsStatus === "ready" && !selectedSession),
    conversation,
    notice,
    refreshSessions,
    sendPrompt,
    steer,
    followUp,
    abort,
  };
}

function validateSnapshot(
  snapshot: NonNullable<SessionSubscribeResult["snapshot"]>,
  selected: BrowserSessionSummary,
): void {
  if (
    snapshot.session.instanceId !== selected.instanceId ||
    snapshot.session.sessionId !== selected.sessionId ||
    snapshot.session.generation !== selected.generation
  ) {
    throw new SteermateError(
      "resync_required",
      "The snapshot no longer matches the selected session generation",
    );
  }

  if (!snapshot.session.instanceId) {
    throw new SteermateError("resync_required", "Invalid snapshot identity");
  }
}
