import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import {
  SessionInfoSchema,
  SnapshotMessageSchema,
  type BrowserSessionSummary,
  type CommandExecutionResult,
} from "@steermate/protocol";

import { SteermateError } from "../lib/errors.js";
import { initialConversation } from "../sessions/conversation.js";
import { Composer } from "./Composer.js";
import { Markdown } from "./Markdown.js";
import { Message } from "./Message.js";
import { SessionList } from "./SessionList.js";
import { SessionView } from "./SessionView.js";
import { ToolExecution } from "./ToolExecution.js";

const session: BrowserSessionSummary = {
  instanceId: "instance-1",
  sessionId: "session-1",
  generation: 1,
  pid: 123,
  cwd: "/home/dev/project",
  name: "project",
  model: "claude-test",
  modelProvider: "test",
  modelId: "claude-test",
  state: "running",
  startedAt: 1_700_000_000_000,
  lastActivityAt: 1_700_000_000_000,
  shared: true,
  control: true,
  connectionState: "connected",
  contextUsage: { tokens: 25_000, contextWindow: 100_000, percent: 25 },
};

function accepted(): Promise<CommandExecutionResult> {
  return Promise.resolve({ status: "accepted", message: "accepted" });
}

describe("session list", () => {
  it("renders shared sessions and reports selection", () => {
    const onSelect = vi.fn();
    render(
      <SessionList
        sessions={[session]}
        status="ready"
        onSelect={onSelect}
        onRefresh={() => undefined}
      />,
    );

    expect(screen.getAllByText("project").length).toBeGreaterThan(0);
    expect(screen.getByText("Running")).toBeTruthy();
    expect(screen.getByText(/ctx 25%/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /project/ }));
    expect(onSelect).toHaveBeenCalledWith("instance-1");
  });

  it("shows a useful empty state without inventing sessions", () => {
    render(
      <SessionList
        sessions={[]}
        status="ready"
        onSelect={() => undefined}
        onRefresh={() => undefined}
      />,
    );
    expect(screen.getByText("No shared sessions are available.")).toBeTruthy();
    expect(screen.getByText(/\/steermate share/)).toBeTruthy();
  });
});

describe("session detail", () => {
  it("shows context usage and escalates the tone near the window limit", () => {
    render(
      <SessionView
        session={session}
        missing={false}
        sessionsLoading={false}
        conversation={{
          ...initialConversation(),
          status: "ready",
          session: SessionInfoSchema.parse({
            instanceId: session.instanceId,
            sessionId: session.sessionId,
            generation: session.generation,
            pid: session.pid,
            cwd: session.cwd,
            name: session.name,
            model: session.model,
            modelProvider: session.modelProvider,
            modelId: session.modelId,
            state: session.state,
            startedAt: session.startedAt,
            lastActivityAt: session.lastActivityAt,
            contextUsage: { tokens: 75_000, contextWindow: 100_000, percent: 75 },
          }),
          contextUsage: { tokens: 75_000, contextWindow: 100_000, percent: 75 },
        }}
        connectionState="connected"
        controlAllowed={false}
        draft=""
        onDraftChange={() => undefined}
        onBack={() => undefined}
        onSend={accepted}
        onSteer={accepted}
        onFollowUp={accepted}
        onAbort={accepted}
      />,
    );

    const usage = screen.getByText("context").closest(".context-usage");
    expect(usage?.textContent).toContain("75%");
    expect(usage?.className).toContain("context-usage--high");
  });
});

describe("message rendering", () => {
  it("renders safe Markdown and code without executing raw HTML", () => {
    const message = SnapshotMessageSchema.parse({
      kind: "assistant",
      id: "assistant-1",
      timestamp: 1,
      content: [
        {
          type: "text",
          text: "# Result\n\nUse `pnpm test`.\n\n```ts\nconst value = 1;\n```\n\n<script>alert(1)</script>",
        },
      ],
    });
    const { container } = render(<Message message={message} />);

    expect(screen.getByRole("heading", { name: "Result" })).toBeTruthy();
    expect(screen.getByText("const value = 1;")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Copy" })).toBeTruthy();
    expect(container.querySelector("script")).toBeNull();
    expect(screen.queryByText("alert(1)")).toBeNull();
  });

  it("renders unsupported images as an explicit fallback", () => {
    const message = SnapshotMessageSchema.parse({
      kind: "user",
      id: "user-1",
      timestamp: 1,
      content: [{ type: "image", mimeType: "image/png" }],
    });
    render(<Message message={message} />);
    expect(screen.getByText(/Image content \(image\/png\)/)).toBeTruthy();
  });
});

describe("tool execution rendering", () => {
  it("shows tool identity, status, arguments, and output", () => {
    render(
      <ToolExecution
        tool={{
          id: "tool-1",
          name: "read",
          status: "failed",
          arguments: { path: "src/index.ts" },
          content: [{ type: "text", text: "permission denied" }],
          startedAt: 1,
          updatedAt: 2,
        }}
      />,
    );

    expect(screen.getByText("read")).toBeTruthy();
    expect(screen.getByText(/failed/)).toBeTruthy();
    expect(screen.getByText("permission denied")).toBeTruthy();
    expect(screen.getAllByText(/src\/index\.ts/).length).toBeGreaterThan(0);
  });
});

describe("composer", () => {
  it("sends on Enter when idle and clears the draft only after acceptance", async () => {
    const onSend = vi.fn(accepted);
    const onDraftChange = vi.fn();
    render(
      <Composer
        draft="hello"
        onDraftChange={onDraftChange}
        agentState="idle"
        connected
        controlAllowed
        onSend={onSend}
        onSteer={accepted}
        onFollowUp={accepted}
        onAbort={accepted}
      />,
    );

    fireEvent.keyDown(screen.getByLabelText("Message Pi"), {
      key: "Enter",
      shiftKey: false,
    });
    await waitFor(() => expect(onSend).toHaveBeenCalledWith("hello"));
    await waitFor(() => expect(onDraftChange).toHaveBeenCalledWith(""));
    expect(await screen.findByText("Prompt accepted by Pi.")).toBeTruthy();
  });

  it("keeps the draft on a failed command", async () => {
    const onDraftChange = vi.fn();
    render(
      <Composer
        draft="keep me"
        onDraftChange={onDraftChange}
        agentState="running"
        connected
        controlAllowed
        onSend={accepted}
        onSteer={() => Promise.reject(new Error("Steering failed"))}
        onFollowUp={accepted}
        onAbort={accepted}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Steer" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Steering failed");
    expect(onDraftChange).not.toHaveBeenCalledWith("");
  });

  it("keeps the draft when the outcome is uncertain", async () => {
    const onDraftChange = vi.fn();
    const uncertain = new SteermateError("request_timeout", "Timed out", { uncertain: true });

    render(
      <Composer
        draft="uncertain"
        onDraftChange={onDraftChange}
        agentState="running"
        connected
        controlAllowed
        onSend={accepted}
        onSteer={() => Promise.reject(uncertain)}
        onFollowUp={accepted}
        onAbort={accepted}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Steer" }));
    expect((await screen.findByRole("alert")).textContent).toContain("may have been applied");
    expect(onDraftChange).not.toHaveBeenCalledWith("");
  });

  it("offers stop and queue while running and disables read-only controls", () => {
    const { rerender } = render(
      <Composer
        draft="queued"
        onDraftChange={() => undefined}
        agentState="running"
        connected
        controlAllowed
        onSend={accepted}
        onSteer={accepted}
        onFollowUp={accepted}
        onAbort={accepted}
      />,
    );
    expect(screen.getByRole("button", { name: "Steer" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Queue" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();

    rerender(
      <Composer
        draft="read only"
        onDraftChange={() => undefined}
        agentState="idle"
        connected
        controlAllowed={false}
        onSend={accepted}
        onSteer={accepted}
        onFollowUp={accepted}
        onAbort={accepted}
      />,
    );
    expect((screen.getByLabelText("Message Pi") as HTMLTextAreaElement).disabled).toBe(true);
  });
});

describe("markdown", () => {
  it("renders tables and safe external links", () => {
    render(<Markdown>{"| a | b |\n| - | - |\n| 1 | 2 |\n\n[link](https://example.com)"}</Markdown>);
    expect(screen.getByRole("table")).toBeTruthy();
    expect(screen.getByRole("link", { name: "link" }).getAttribute("rel")).toBe(
      "noreferrer noopener",
    );
  });

  it("does not create unsafe links", () => {
    render(<Markdown>{"[bad](javascript:alert(1))"}</Markdown>);
    expect(screen.queryByRole("link", { name: "bad" })).toBeNull();
  });
});
