import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { AuthClient } from "./authClient.js";
import { AuthProvider } from "./AuthProvider.js";
import { useAuth } from "./authContext.js";
import { AuthContext } from "./authContext.js";
import { PairingScreen } from "./PairingScreen.js";

function AuthProbe() {
  const auth = useAuth();
  return <p>{auth.status}</p>;
}

describe("authentication UI", () => {
  it("shows pairing when the browser has no session", async () => {
    const fetchImpl = vi.fn(
      async () => new Response(JSON.stringify({ authenticated: false }), { status: 200 }),
    ) as unknown as typeof fetch;

    render(
      <AuthProvider client={new AuthClient({ fetchImpl })}>
        <AuthProbe />
      </AuthProvider>,
    );

    expect(await screen.findByText("unauthenticated")).toBeTruthy();
  });

  it("submits a pairing code and clears it on success", async () => {
    let pairedCode: string | undefined;
    const pair = vi.fn(async (code: string) => {
      pairedCode = code;
    });

    render(
      <AuthContext.Provider
        value={{
          status: "unauthenticated",
          auth: undefined,
          error: undefined,
          pairing: false,
          pair,
          logout: async () => undefined,
          refresh: async () => undefined,
        }}
      >
        <PairingScreen />
      </AuthContext.Provider>,
    );

    fireEvent.change(screen.getByLabelText("Pairing code"), {
      target: { value: "abcde-12345" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Pair" }));

    await waitFor(() => expect(pair).toHaveBeenCalledWith("ABCDE-12345"));
    expect(pairedCode).toBe("ABCDE-12345");
  });

  it("shows a safe pairing failure and allows another attempt", () => {
    render(
      <AuthContext.Provider
        value={{
          status: "unauthenticated",
          auth: undefined,
          error: "That pairing code is invalid, expired, or already used.",
          pairing: false,
          pair: async () => undefined,
          logout: async () => undefined,
          refresh: async () => undefined,
        }}
      >
        <PairingScreen />
      </AuthContext.Provider>,
    );

    expect(screen.getByRole("alert").textContent).toContain("invalid");
    expect((screen.getByLabelText("Pairing code") as HTMLInputElement).disabled).toBe(false);
  });

  it("logs out locally even when the daemon logout request fails", async () => {
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ authenticated: true, capabilities: ["read"] }), {
          status: 200,
        }),
    ) as unknown as typeof fetch;
    const authClient = new AuthClient({ fetchImpl });
    vi.spyOn(authClient, "logout").mockRejectedValue(new Error("offline"));

    function LogoutProbe() {
      const auth = useAuth();
      return (
        <div>
          <p>{auth.status}</p>
          <button type="button" onClick={() => void auth.logout()}>
            logout
          </button>
        </div>
      );
    }

    render(
      <AuthProvider client={authClient}>
        <LogoutProbe />
      </AuthProvider>,
    );
    expect(await screen.findByText("authenticated")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "logout" }));
    await waitFor(() => expect(screen.getByText("unauthenticated")).toBeTruthy());
  });
});
