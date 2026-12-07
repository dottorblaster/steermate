import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { BrowserAuthState } from "@steermate/protocol";

import { AuthClient } from "./authClient.js";
import { AuthContext, type AuthContextValue, type AuthStatus } from "./authContext.js";
import { isSteermateError, readableError, SteermateError } from "../lib/errors.js";

export interface AuthProviderProps {
  children: ReactNode;
  client?: AuthClient;
}

export function AuthProvider({ children, client }: AuthProviderProps) {
  const authClient = useMemo(() => client ?? new AuthClient(), [client]);
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [auth, setAuth] = useState<BrowserAuthState | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [pairing, setPairing] = useState(false);
  const mounted = useRef(true);
  const authRef = useRef<BrowserAuthState | undefined>(undefined);
  authRef.current = auth;

  const verify = useCallback(async () => {
    try {
      const next = await authClient.checkSession();

      if (!mounted.current) {
        return;
      }

      if (next.authenticated) {
        setAuth(next);
        setStatus("authenticated");
        setError(undefined);
      } else {
        setAuth(undefined);
        setStatus("unauthenticated");
      }
    } catch (cause) {
      if (!mounted.current) {
        return;
      }

      const authEnded = isSteermateError(cause) && cause.code === "not_authenticated";

      if (authRef.current?.authenticated && !authEnded) {
        setError(readableError(cause));
        return;
      }

      setAuth(undefined);
      setStatus("unauthenticated");
      setError(readableError(cause));
    }
  }, [authClient]);

  useEffect(() => {
    mounted.current = true;
    void verify();

    return () => {
      mounted.current = false;
    };
  }, [verify]);

  useEffect(() => {
    if (status !== "authenticated") {
      return;
    }

    const interval = window.setInterval(() => {
      void verify();
    }, 30_000);
    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void verify();
      }
    };

    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.clearInterval(interval);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [status, verify]);

  const pair = useCallback(
    async (code: string) => {
      setPairing(true);
      setError(undefined);

      try {
        const next = await authClient.pair(code);

        if (!mounted.current) {
          return;
        }

        setAuth(next);
        setStatus("authenticated");
      } catch (cause) {
        if (mounted.current) {
          setError(
            cause instanceof SteermateError && cause.code === "rate_limited"
              ? cause.message
              : readableError(cause),
          );
        }

        throw cause;
      } finally {
        if (mounted.current) {
          setPairing(false);
        }
      }
    },
    [authClient],
  );

  const logout = useCallback(async () => {
    const csrfToken = auth?.csrfToken;

    setAuth(undefined);
    setStatus("unauthenticated");
    setError(undefined);

    if (csrfToken) {
      try {
        await authClient.logout(csrfToken);
      } catch {
        // Local authentication state is cleared even if the daemon is unreachable.
      }
    }
  }, [auth?.csrfToken, authClient]);

  const value = useMemo<AuthContextValue>(
    () => ({
      status,
      auth,
      error,
      pairing,
      pair,
      logout,
      refresh: verify,
    }),
    [status, auth, error, pairing, pair, logout, verify],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}
