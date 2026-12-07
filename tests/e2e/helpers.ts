import { expect, type Page } from "@playwright/test";

export const ADMIN_URL = "http://127.0.0.1:7432";

export async function admin(path: string, body?: unknown): Promise<Response> {
  return fetch(`${ADMIN_URL}${path}`, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? undefined : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export async function resetServer(): Promise<void> {
  const response = await admin("/reset", {});
  expect(response.ok).toBe(true);
}

export async function pairingCode(capabilities: string[] = ["read", "control"]): Promise<string> {
  const response = await admin("/pairing", { capabilities });
  expect(response.ok).toBe(true);
  const body = (await response.json()) as { code: string };
  return body.code;
}

export async function authenticate(
  page: Page,
  capabilities: string[] = ["read", "control"],
): Promise<void> {
  const code = await pairingCode(capabilities);
  await page.goto("/");
  await page.getByLabel("Pairing code").fill(code);
  await page.getByRole("button", { name: "Pair" }).click();
  await expect(page.getByRole("heading", { name: "Sessions" })).toBeVisible();
}

export async function openSession(page: Page, name: string): Promise<void> {
  await page.getByRole("button", { name: new RegExp(name) }).click();
  await expect(page.locator(".session-view h1")).toHaveText(name);
}

export async function commands(): Promise<
  Array<{ instanceId: string; type: string; message?: string }>
> {
  const response = await admin("/commands");
  expect(response.ok).toBe(true);
  const body = (await response.json()) as {
    commands: Array<{ instanceId: string; type: string; message?: string }>;
  };
  return body.commands;
}

export async function emit(session: "a" | "b" | "c", event: unknown, count = 1): Promise<void> {
  const response = await admin("/emit", { session, event, count });
  expect(response.ok).toBe(true);
}

export async function disconnectBrowsers(): Promise<void> {
  const response = await admin("/disconnect", {});
  expect(response.ok).toBe(true);
}

export async function share(
  session: "a" | "b" | "c",
  shared: boolean,
  control = shared,
): Promise<void> {
  const response = await admin("/share", { session, shared, control });
  expect(response.ok).toBe(true);
}

export function messageStarted(id: string, text: string) {
  return {
    type: "message.started",
    message: {
      kind: "assistant",
      id,
      timestamp: Date.now(),
      content: [{ type: "text", text }],
      provider: "anthropic",
      model: "claude-sonnet-test",
    },
  };
}

export function messageDelta(id: string, delta: string) {
  return {
    type: "message.delta",
    messageId: id,
    contentIndex: 0,
    block: "text",
    delta,
    replace: false,
  };
}

export function messageCompleted(id: string, text: string) {
  return {
    type: "message.completed",
    message: {
      kind: "assistant",
      id,
      timestamp: Date.now(),
      content: [{ type: "text", text }],
      provider: "anthropic",
      model: "claude-sonnet-test",
      stopReason: "stop",
    },
    replace: true,
  };
}
