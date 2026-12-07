import { useMemo, useState } from "react";

import { AuthProvider } from "../auth/AuthProvider.js";
import { useAuth } from "../auth/authContext.js";
import { AuthClient } from "../auth/authClient.js";
import { PairingScreen } from "../auth/PairingScreen.js";
import { BrandMark } from "../components/BrandMark.js";
import { ConnectionStatus } from "../components/ConnectionStatus.js";
import { EmptyState } from "../components/EmptyState.js";
import { ErrorBoundary } from "../components/ErrorBoundary.js";
import { SessionList } from "../components/SessionList.js";
import { SessionView } from "../components/SessionView.js";
import { ThemeToggle } from "../components/ThemeToggle.js";
import { useHashRoute } from "../hooks/useHashRoute.js";
import { useSessionWorkspace } from "../sessions/useSessionWorkspace.js";

export function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <Root />
      </AuthProvider>
    </ErrorBoundary>
  );
}

function Root() {
  const auth = useAuth();

  if (auth.status === "loading") {
    return <LoadingScreen />;
  }

  if (auth.status === "unauthenticated" || !auth.auth) {
    return <PairingScreen />;
  }

  return <Workspace />;
}

function Workspace() {
  const auth = useAuth();
  const authClient = useMemo(() => new AuthClient(), []);
  const { selectedId, selectSession, showSessionList } = useHashRoute();
  const workspace = useSessionWorkspace({
    enabled: auth.status === "authenticated",
    selectedId,
    authClient,
    onAuthRequired: () => {
      void auth.refresh();
    },
  });
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const selected = workspace.selectedSession;
  const draft = selectedId ? (drafts[selectedId] ?? "") : "";
  const controlAllowed =
    Boolean(auth.auth?.capabilities?.includes("control")) && Boolean(selected?.control);
  const selectedLoading = workspace.sessionsStatus === "loading" && workspace.sessions.length === 0;

  const onDraftChange = (value: string) => {
    if (!selectedId) {
      return;
    }

    setDrafts((current) => ({ ...current, [selectedId]: value }));
  };

  return (
    <div className="workspace">
      <header className="workspace__header">
        <div className="workspace__brand">
          <BrandMark />
          <span className="workspace__tagline">same agent</span>
        </div>
        <div className="workspace__controls">
          <ConnectionStatus state={workspace.connectionState} error={workspace.connectionError} />
          <ThemeToggle />
          <button
            type="button"
            className="button button--small button--quiet"
            onClick={() => void auth.logout()}
          >
            Log out
          </button>
        </div>
      </header>

      <div className={`workspace__body${selectedId ? " workspace__body--detail" : ""}`}>
        <aside className="workspace__sidebar" aria-label="Session navigation">
          <SessionList
            sessions={workspace.sessions}
            selectedId={selectedId}
            status={workspace.sessionsStatus}
            error={workspace.sessionsError}
            onSelect={selectSession}
            onRefresh={() => void workspace.refreshSessions()}
          />
          <div className="workspace__sidebar-footer">
            <span>{workspace.sessions.length} shared</span>
            <span>{auth.auth?.capabilities?.includes("control") ? "control" : "read only"}</span>
          </div>
        </aside>

        <main className="workspace__main" id="workspace-main">
          {!selectedId &&
          workspace.sessions.length === 0 &&
          workspace.sessionsStatus === "ready" ? (
            <EmptyState eyebrow="Steermate" title="No session selected">
              <p>
                Shared Pi sessions will appear in the list. Select one to read its conversation.
              </p>
            </EmptyState>
          ) : (
            <SessionView
              session={selected}
              missing={workspace.selectedMissing}
              sessionsLoading={selectedLoading}
              conversation={workspace.conversation}
              connectionState={workspace.connectionState}
              connectionError={workspace.connectionError}
              controlAllowed={controlAllowed}
              draft={draft}
              onDraftChange={onDraftChange}
              onBack={showSessionList}
              onSend={workspace.sendPrompt}
              onSteer={workspace.steer}
              onFollowUp={workspace.followUp}
              onAbort={workspace.abort}
              notice={
                workspace.notice
                  ? { level: workspace.notice.level, message: workspace.notice.message }
                  : undefined
              }
            />
          )}
        </main>
      </div>
    </div>
  );
}

function LoadingScreen() {
  return (
    <main className="loading-screen" aria-busy="true">
      <BrandMark />
      <p role="status">Checking browser access…</p>
    </main>
  );
}
