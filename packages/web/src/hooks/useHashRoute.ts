import { useCallback, useEffect, useState } from "react";

const SESSION_PREFIX = "#/session/";

function readSelectedId(): string | undefined {
  if (typeof window === "undefined") {
    return undefined;
  }

  const hash = window.location.hash;

  if (!hash.startsWith(SESSION_PREFIX)) {
    return undefined;
  }

  try {
    return decodeURIComponent(hash.slice(SESSION_PREFIX.length)) || undefined;
  } catch {
    return undefined;
  }
}

export function useHashRoute(): {
  selectedId: string | undefined;
  selectSession: (instanceId: string) => void;
  showSessionList: () => void;
} {
  const [selectedId, setSelectedId] = useState(readSelectedId);

  useEffect(() => {
    const onChange = () => setSelectedId(readSelectedId());
    window.addEventListener("hashchange", onChange);
    window.addEventListener("popstate", onChange);
    return () => {
      window.removeEventListener("hashchange", onChange);
      window.removeEventListener("popstate", onChange);
    };
  }, []);

  const selectSession = useCallback((instanceId: string) => {
    const next = `${SESSION_PREFIX}${encodeURIComponent(instanceId)}`;

    if (window.location.hash !== next) {
      window.location.hash = next;
    }
  }, []);

  const showSessionList = useCallback(() => {
    if (window.location.hash) {
      window.location.hash = "#/";
    }
  }, []);

  return { selectedId, selectSession, showSessionList };
}
