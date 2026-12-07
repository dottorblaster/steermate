import {
  SessionIdentitySchema,
  type BrowserSessionSummary,
  type ContextUsage,
  type JsonValue,
  type SessionState,
} from "@steermate/protocol";

export function repoName(cwd: string): string {
  const normalized = cwd.replace(/[\\/]+$/, "");
  const parts = normalized.split(/[\\/]/);
  return parts[parts.length - 1] || cwd;
}

export function sessionTitle(session: BrowserSessionSummary): string {
  return session.name?.trim() || repoName(session.cwd);
}

export function sessionSubtitle(session: BrowserSessionSummary): string {
  return session.cwd;
}

export function sessionTarget(session: BrowserSessionSummary) {
  return SessionIdentitySchema.parse({
    instanceId: session.instanceId,
    sessionId: session.sessionId,
    generation: session.generation,
  });
}

export function formatRelativeTime(timestamp: number, now = Date.now()): string {
  const delta = Math.max(0, now - timestamp);

  if (delta < 10_000) {
    return "just now";
  }

  if (delta < 60_000) {
    return `${Math.floor(delta / 1_000)}s ago`;
  }

  if (delta < 3_600_000) {
    return `${Math.floor(delta / 60_000)}m ago`;
  }

  if (delta < 86_400_000) {
    return `${Math.floor(delta / 3_600_000)}h ago`;
  }

  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
  }).format(new Date(timestamp));
}

export function formatClock(timestamp: number): string {
  return new Intl.DateTimeFormat(undefined, {
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(timestamp));
}

export function sessionStateLabel(state: SessionState): string {
  switch (state) {
    case "running":
      return "Running";
    case "idle":
      return "Idle";
    case "waiting":
      return "Waiting for user";
    case "disconnected":
      return "Disconnected";
  }
}

export function sessionStateTone(state: SessionState): string {
  switch (state) {
    case "running":
      return "active";
    case "waiting":
      return "waiting";
    case "disconnected":
      return "muted";
    case "idle":
      return "idle";
  }
}

export function compactJson(value: JsonValue, maxLength = 140): string {
  const text = JSON.stringify(value);

  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, maxLength - 1)}…`;
}

export function prettyJson(value: JsonValue): string {
  return JSON.stringify(value, null, 2);
}

export function truncateText(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }

  return `${text.slice(0, maxLength)}\n\n[truncated ${text.length - maxLength} characters]`;
}

export function safeExternalHref(href: string | undefined): string | undefined {
  if (!href) {
    return undefined;
  }

  try {
    const url = new URL(href, window.location.href);

    if (url.protocol !== "http:" && url.protocol !== "https:") {
      return undefined;
    }

    return url.href;
  } catch {
    return undefined;
  }
}

export function classNames(...values: Array<string | false | null | undefined>): string {
  return values.filter(Boolean).join(" ");
}

export function formatContextPercent(usage?: ContextUsage): string | undefined {
  if (!usage || usage.percent === null) {
    return undefined;
  }

  return `${Math.round(usage.percent)}%`;
}

export function contextUsageTone(usage?: ContextUsage): "normal" | "high" | "critical" {
  const percent = usage?.percent;

  if (percent === null || percent === undefined) {
    return "normal";
  }

  if (percent >= 90) {
    return "critical";
  }

  if (percent >= 75) {
    return "high";
  }

  return "normal";
}

export function contextUsageTitle(usage?: ContextUsage): string | undefined {
  if (!usage) {
    return undefined;
  }

  const window = usage.contextWindow.toLocaleString();

  if (usage.tokens === null) {
    return `Context window ${window} tokens`;
  }

  return `${usage.tokens.toLocaleString()} of ${window} tokens`;
}
