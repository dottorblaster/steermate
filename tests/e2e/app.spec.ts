import { expect, test } from "@playwright/test";

import {
  authenticate,
  commands,
  disconnectBrowsers,
  emit,
  messageCompleted,
  messageDelta,
  messageStarted,
  openSession,
  pairingCode,
  resetServer,
  share,
} from "./helpers.js";

test.beforeEach(async () => {
  await resetServer();
});

test("rejects invalid pairing and accepts a local pairing code", async ({ page }) => {
  await page.goto("/");
  await page.getByLabel("Pairing code").fill("AAAAA-AAAAA");
  await page.getByRole("button", { name: "Pair" }).click();
  await expect(page.getByRole("alert")).toContainText("invalid, expired, or already used");

  const code = await pairingCode();
  await page.getByLabel("Pairing code").fill(code);
  await page.getByRole("button", { name: "Pair" }).click();
  await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible();
  await expect(page.locator(".session-item")).toHaveCount(2);
});

test("shows shared sessions, hides unshared sessions, and switches sessions", async ({ page }) => {
  await authenticate(page);
  await expect(page.locator(".session-item")).toHaveCount(2);
  await expect(page.getByRole("button", { name: /Hidden session/ })).toHaveCount(0);

  await openSession(page, "Parser service");
  await expect(page.getByText("Review the parser and run the tests.")).toBeVisible();
  await expect(
    page.getByRole("button", { name: /Parser service/ }).locator(".context-usage"),
  ).toContainText("ctx 25%");
  await expect(page.locator(".session-view__meta .context-usage")).toContainText("25%");
  await expect(page.locator(".code-block").getByText("const value = 1;")).toBeVisible();

  await page.getByRole("button", { name: /API gateway/ }).click();
  await expect(page.locator(".session-view h1")).toHaveText("API gateway");
  await expect(page.getByText("Check the API gateway logs.")).toBeVisible();
});

test("renders streaming messages and tool executions", async ({ page }) => {
  await authenticate(page);
  await openSession(page, "Parser service");

  await emit("a", {
    type: "session.context_usage_changed",
    contextUsage: { tokens: 80_000, contextWindow: 100_000, percent: 80 },
  });
  const contextUsage = page.locator(".session-view__meta .context-usage");
  await expect(contextUsage).toContainText("80%");
  await expect(contextUsage).toHaveClass(/context-usage--high/);

  await emit("a", messageStarted("stream-1", "Working"));
  await emit("a", messageDelta("stream-1", " on it"));
  await emit("a", messageCompleted("stream-1", "Working on it."));
  await expect(page.getByText("Working on it.")).toBeVisible();

  await emit("a", {
    type: "tool.started",
    toolCallId: "tool-e2e",
    toolName: "grep",
    arguments: { pattern: "token" },
  });
  await emit("a", {
    type: "tool.updated",
    toolCallId: "tool-e2e",
    toolName: "grep",
    content: [{ type: "text", text: "partial match" }],
  });
  await emit("a", {
    type: "tool.completed",
    toolCallId: "tool-e2e",
    toolName: "grep",
    content: [{ type: "text", text: "search result" }],
    isError: false,
    durationMs: 12,
  });

  const tool = page.locator(".tool").filter({ hasText: "grep" });
  await expect(tool).toBeVisible();
  await tool.locator("summary").click();
  await expect(tool.getByText("search result")).toBeVisible();
});

test("sends prompt, steering, queued follow-up, and cancellation through the protocol", async ({
  page,
}) => {
  await authenticate(page);
  await openSession(page, "Parser service");

  const composer = page.getByLabel("Message Pi");
  await composer.fill("ordinary prompt");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Prompt accepted by Pi.")).toBeVisible();
  await expect.poll(async () => (await commands()).at(-1)?.type).toBe("session.prompt");
  await emit("a", { type: "agent.started" });
  await expect(page.getByRole("button", { name: "Steer" })).toBeVisible();

  await composer.fill("steer now");
  await page.getByRole("button", { name: "Steer" }).click();
  await expect.poll(async () => (await commands()).at(-1)?.type).toBe("session.steer");
  await expect(page.getByText("Steering message accepted.")).toBeVisible();

  await composer.fill("follow later");
  await page.getByRole("button", { name: "Queue" }).click();
  await expect.poll(async () => (await commands()).at(-1)?.type).toBe("session.followUp");

  await page.getByRole("button", { name: "Stop" }).click();
  await expect.poll(async () => (await commands()).at(-1)?.type).toBe("session.abort");
  await expect(page.locator(".session-view__status").getByText("Idle")).toBeVisible();
});

test("respects read-only browser capabilities", async ({ page }) => {
  await authenticate(page, ["read"]);
  await openSession(page, "Parser service");
  await expect(page.getByLabel("Message Pi")).toHaveCount(0);
  await expect(page.getByText(/read-only access/i)).toBeVisible();
});

test("reconnects, replays buffered events, and does not duplicate messages", async ({ page }) => {
  await authenticate(page);
  await openSession(page, "Parser service");
  await expect(page.getByText("Review the parser and run the tests.")).toBeVisible();
  await disconnectBrowsers();
  await expect(page.locator(".workspace__controls .connection-status")).toContainText(
    /Reconnecting|Offline/,
  );
  await emit("a", { type: "session.notice", level: "info", message: "replay-notice" });
  await expect(page.locator(".workspace__controls .connection-status")).toContainText("Connected");
  await expect(page.getByText("replay-notice")).toBeVisible();
  await expect(page.getByText("Review the parser and run the tests.")).toHaveCount(1);
});

test("resynchronizes from a snapshot after a replay gap", async ({ page }) => {
  await authenticate(page);
  await openSession(page, "Parser service");
  const subscribeFrames: Array<{ command: string; hasCursor: boolean }> = [];
  page.on("websocket", (socket) => {
    socket.on("framesent", (frame) => {
      try {
        const payload = JSON.parse(String(frame.payload)) as {
          type?: string;
          command?: { type?: string; payload?: { afterSequence?: number } };
        };

        if (payload.type === "request" && payload.command?.type === "session.subscribe") {
          subscribeFrames.push({
            command: payload.command.type,
            hasCursor: payload.command.payload?.afterSequence !== undefined,
          });
        }
      } catch {
        // Ignore non-JSON frames.
      }
    });
  });

  const before = subscribeFrames.filter((frame) => !frame.hasCursor).length;
  await disconnectBrowsers();
  await expect(page.locator(".workspace__controls .connection-status")).toContainText(
    /Reconnecting|Offline/,
  );
  await emit("a", { type: "session.notice", level: "info", message: "gap" }, 5);
  await expect(page.locator(".workspace__controls .connection-status")).toContainText("Connected");
  await expect
    .poll(() => subscribeFrames.filter((frame) => !frame.hasCursor).length)
    .toBeGreaterThan(before);
  await expect(page.getByText("Review the parser and run the tests.")).toHaveCount(1);
});

test("removes access immediately when sharing is revoked", async ({ page }) => {
  await authenticate(page);
  await openSession(page, "Parser service");
  await share("a", false);
  await expect(
    page.getByRole("heading", { name: "This session is no longer shared." }),
  ).toBeVisible();
  await expect(page.getByRole("button", { name: /Parser service/ })).toHaveCount(0);
});

test("supports concurrent authenticated browser sessions", async ({ browser }) => {
  const firstContext = await browser.newContext();
  const secondContext = await browser.newContext();
  const first = await firstContext.newPage();
  const second = await secondContext.newPage();

  try {
    await Promise.all([authenticate(first), authenticate(second)]);
    await expect(first.locator(".session-item")).toHaveCount(2);
    await expect(second.locator(".session-item")).toHaveCount(2);
    await openSession(first, "Parser service");
    await openSession(second, "API gateway");
    await expect(first.getByText("Review the parser and run the tests.")).toBeVisible();
    await expect(second.getByText("Check the API gateway logs.")).toBeVisible();
  } finally {
    await firstContext.close();
    await secondContext.close();
  }
});

test("cycles the UI theme without affecting session access", async ({ page }) => {
  await authenticate(page);
  const toggle = page.getByRole("button", { name: /Switch theme/ });
  await toggle.click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
  await toggle.click();
  await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(page.locator(".session-item")).toHaveCount(2);
});
test("logout clears authenticated application state", async ({ page }) => {
  await authenticate(page);
  await expect(page.locator(".session-item")).toHaveCount(2);
  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page.getByRole("heading", { name: "Pair this browser" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Sessions" })).toHaveCount(0);
});

test.describe("mobile layout", () => {
  test.use({ viewport: { width: 390, height: 844 } });

  test("navigates from the session list to detail and back", async ({ page }) => {
    await authenticate(page);
    await expect(page.locator(".session-item")).toHaveCount(2);
    await openSession(page, "Parser service");
    await expect(page.getByText("Review the parser and run the tests.")).toBeVisible();
    await page
      .getByRole("button", { name: /Sessions/ })
      .first()
      .click();
    await expect(page.locator(".session-list")).toBeVisible();
    await expect(page.locator(".session-view h1")).toHaveCount(0);
  });
});
