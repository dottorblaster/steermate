import type { BrowserCapability, BrowserCommand, BrowserStreamIdentity } from "@steermate/protocol";

export interface BrowserCommandOutcome {
  result: unknown;
  activate?: () => void;
}

export interface BrowserConnectionView {
  readonly id: string;
  readonly tokenHash: string;
  readonly capabilities: BrowserCapability[];
}

export interface BrowserConnectionHost {
  executeCommand(
    connection: BrowserConnectionView,
    command: BrowserCommand,
  ): Promise<BrowserCommandOutcome>;
  onConnectionClosed(connection: BrowserConnectionView): void;
}

export interface BrowserSubscription {
  id: string;
  stream: BrowserStreamIdentity;
}
