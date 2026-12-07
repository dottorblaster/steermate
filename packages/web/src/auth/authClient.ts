import { BrowserAuthStateSchema, type BrowserAuthState } from "@steermate/protocol";

import { SteermateError } from "../lib/errors.js";

export interface AuthClientOptions {
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}

export class AuthClient {
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: AuthClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? "";
    this.fetchImpl = options.fetchImpl ?? fetch.bind(globalThis);
  }

  async checkSession(): Promise<BrowserAuthState> {
    let response: Response;

    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/auth/session`, {
        credentials: "same-origin",
        cache: "no-store",
      });
    } catch (error) {
      throw new SteermateError("daemon_unavailable", "Cannot reach the Steermate daemon", {
        cause: error,
      });
    }

    if (!response.ok) {
      throw new SteermateError(
        response.status === 401 ? "not_authenticated" : "daemon_unavailable",
        response.status === 401 ? "Authentication required" : "The daemon is unavailable",
        { status: response.status },
      );
    }

    return parseAuthState(await response.json());
  }

  async pair(code: string): Promise<BrowserAuthState> {
    let response: Response;

    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/auth/pair`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
    } catch (error) {
      throw new SteermateError("daemon_unavailable", "Cannot reach the Steermate daemon", {
        cause: error,
      });
    }

    if (!response.ok) {
      throw pairingError(response.status);
    }

    return parseAuthState(await response.json());
  }

  async logout(csrfToken: string): Promise<void> {
    let response: Response;

    try {
      response = await this.fetchImpl(`${this.baseUrl}/api/auth/logout`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "x-steermate-csrf": csrfToken },
      });
    } catch (error) {
      throw new SteermateError("daemon_unavailable", "Cannot reach the Steermate daemon", {
        cause: error,
      });
    }

    if (!response.ok && response.status !== 401) {
      throw new SteermateError("logout_failed", "Could not end the browser session", {
        status: response.status,
      });
    }
  }
}

function parseAuthState(value: unknown): BrowserAuthState {
  const parsed = BrowserAuthStateSchema.safeParse(value);

  if (!parsed.success) {
    throw new SteermateError("invalid_response", "The daemon returned an invalid auth state");
  }

  return parsed.data;
}

function pairingError(status: number): SteermateError {
  if (status === 429) {
    return new SteermateError(
      "rate_limited",
      "Too many pairing attempts. Wait a moment and try again.",
      { status },
    );
  }

  if (status === 403) {
    return new SteermateError("forbidden", "Pairing from this origin is not allowed.", {
      status,
    });
  }

  if (status === 413) {
    return new SteermateError("pairing_failed", "The pairing request is too large.", { status });
  }

  return new SteermateError(
    "pairing_failed",
    "That pairing code is invalid, expired, or already used.",
    { status },
  );
}
