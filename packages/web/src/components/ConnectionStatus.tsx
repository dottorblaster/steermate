import type { ConnectionState } from "../transport/connectionManager.js";
import { classNames } from "../lib/format.js";

export interface ConnectionStatusProps {
  state: ConnectionState;
  error?: string;
}

const LABELS: Record<ConnectionState, string> = {
  connecting: "Connecting",
  connected: "Connected",
  reconnecting: "Reconnecting",
  offline: "Offline",
  auth_required: "Authentication required",
  protocol_incompatible: "Incompatible protocol",
  stopped: "Disconnected",
};

export function ConnectionStatus({ state, error }: ConnectionStatusProps) {
  return (
    <span
      className={classNames("connection-status", `connection-status--${state}`)}
      title={error ?? LABELS[state]}
      aria-live="polite"
      role="status"
    >
      <span className="status-dot" aria-hidden="true" />
      <span>{LABELS[state]}</span>
    </span>
  );
}
