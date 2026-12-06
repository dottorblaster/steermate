import {
  BrowserStreamIdentitySchema,
  browserStreamKey,
  type BrowserResyncReason,
  type BrowserStreamEvent,
  type BrowserStreamIdentity,
  type EventEnvelope,
} from "@steermate/protocol";

export interface EventBrokerOptions {
  daemonInstanceId: string;
  maxEvents: number;
  maxBytes: number;
  maxStreams?: number;
  now?: () => number;
}

export interface BrokerSubscriptionCallbacks {
  deliver: (event: BrowserStreamEvent) => void;
  resync: (reason: BrowserResyncReason, message?: string) => void;
}

export interface BrokerSubscription {
  readonly id: string;
  readonly clientId: string;
  readonly stream: BrowserStreamIdentity;
  cursor: number;
  active: boolean;
  closed: boolean;
}

export interface SubscribeFromSnapshotResult {
  subscription: BrokerSubscription;
}

export interface SubscribeFromCursorResult {
  subscription: BrokerSubscription;
  replay: {
    fromSequence: number;
    toSequence: number;
    events: BrowserStreamEvent[];
  };
}

interface StoredEvent {
  sequence: number;
  timestamp: number;
  bytes: number;
  event: BrowserStreamEvent;
}

interface Gap {
  fromSequence: number;
  toSequence: number;
}

interface StreamState {
  identity: BrowserStreamIdentity;
  key: string;
  events: StoredEvent[];
  bytes: number;
  lastSequence: number;
  gaps: Gap[];
  subscriptions: Set<SubscriptionState>;
  lastEventAt: number;
}

interface SubscriptionState extends BrokerSubscription {
  callbacks: BrokerSubscriptionCallbacks;
  streamState: StreamState;
}

const DEFAULT_MAX_STREAMS = 512;

export class ReplayUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplayUnavailableError";
  }
}

export class SessionEventBroker {
  private readonly daemonInstanceId: string;
  private readonly maxEvents: number;
  private readonly maxBytes: number;
  private readonly maxStreams: number;
  private readonly now: () => number;
  private readonly streams = new Map<string, StreamState>();
  private readonly subscriptions = new Map<string, SubscriptionState>();

  constructor(options: EventBrokerOptions) {
    assertPositive(options.maxEvents, "maxEvents");
    assertPositive(options.maxBytes, "maxBytes");
    this.daemonInstanceId = options.daemonInstanceId;
    this.maxEvents = options.maxEvents;
    this.maxBytes = options.maxBytes;
    this.maxStreams = options.maxStreams ?? DEFAULT_MAX_STREAMS;
    this.now = options.now ?? Date.now;
  }

  get streamCount(): number {
    return this.streams.size;
  }

  get subscriptionCount(): number {
    return this.subscriptions.size;
  }

  ensureStream(session: { instanceId: string; sessionId: string; generation: number }): void {
    const identity = this.identityOf(session);
    const key = browserStreamKey(identity);

    if (this.streams.has(key)) {
      return;
    }

    this.enforceStreamLimit();
    this.streams.set(key, {
      identity,
      key,
      events: [],
      bytes: 0,
      lastSequence: 0,
      gaps: [],
      subscriptions: new Set(),
      lastEventAt: this.now(),
    });
  }

  identityOf(session: {
    instanceId: string;
    sessionId: string;
    generation: number;
  }): BrowserStreamIdentity {
    return BrowserStreamIdentitySchema.parse({
      daemonInstanceId: this.daemonInstanceId,
      instanceId: session.instanceId,
      sessionId: session.sessionId,
      generation: session.generation,
    });
  }

  observe(envelope: EventEnvelope): void {
    const identity = this.identityOf(envelope);
    const key = browserStreamKey(identity);
    let stream = this.streams.get(key);

    if (!stream) {
      this.enforceStreamLimit();
      stream = {
        identity,
        key,
        events: [],
        bytes: 0,
        lastSequence: 0,
        gaps: [],
        subscriptions: new Set(),
        lastEventAt: this.now(),
      };
      this.streams.set(key, stream);
    }

    if (envelope.sequence <= stream.lastSequence) {
      return;
    }

    if (envelope.sequence > stream.lastSequence + 1) {
      stream.gaps.push({
        fromSequence: stream.lastSequence + 1,
        toSequence: envelope.sequence - 1,
      });

      if (stream.gaps.length > 32) {
        stream.gaps.shift();
      }
    }

    const stored: StoredEvent = {
      sequence: envelope.sequence,
      timestamp: envelope.timestamp,
      bytes: Buffer.byteLength(
        JSON.stringify({
          stream: identity,
          sequence: envelope.sequence,
          timestamp: envelope.timestamp,
          event: envelope.event,
        }),
        "utf8",
      ),
      event: {
        stream: identity,
        sequence: envelope.sequence,
        timestamp: envelope.timestamp,
        event: envelope.event,
      },
    };

    stream.events.push(stored);
    stream.bytes += stored.bytes;
    stream.lastSequence = envelope.sequence;
    stream.lastEventAt = this.now();
    this.evict(stream);

    for (const subscription of [...stream.subscriptions]) {
      this.deliverLive(subscription, stored);
    }
  }

  onSessionRemoved(
    session: { instanceId: string; sessionId: string; generation: number },
    reason: BrowserResyncReason = "session_changed",
  ): void {
    const identity = this.identityOf(session);
    this.dropStream(browserStreamKey(identity), reason, "The session is no longer available");
  }

  onSharingRevoked(session: { instanceId: string; sessionId: string; generation: number }): void {
    const identity = this.identityOf(session);
    this.dropStream(browserStreamKey(identity), "sharing_revoked", "Session sharing was revoked");
  }

  subscribeFromSnapshot(
    streamIdentity: BrowserStreamIdentity,
    snapshotSequence: number,
    subscriptionId: string,
    clientId: string,
    callbacks: BrokerSubscriptionCallbacks,
  ): SubscribeFromSnapshotResult {
    const stream = this.requireStream(streamIdentity);

    if (snapshotSequence > stream.lastSequence) {
      stream.lastSequence = snapshotSequence;
    } else if (
      snapshotSequence < stream.lastSequence &&
      !this.canReplay(stream, snapshotSequence)
    ) {
      throw new ReplayUnavailableError(
        "The snapshot watermark is older than the available event buffer",
      );
    }

    const subscription = this.createSubscription(
      stream,
      subscriptionId,
      clientId,
      snapshotSequence,
      callbacks,
      false,
    );

    return { subscription };
  }

  subscribeFromCursor(
    streamIdentity: BrowserStreamIdentity,
    afterSequence: number,
    subscriptionId: string,
    clientId: string,
    callbacks: BrokerSubscriptionCallbacks,
  ): SubscribeFromCursorResult {
    const stream = this.requireStream(streamIdentity);

    if (afterSequence > stream.lastSequence) {
      throw new ReplayUnavailableError("The replay cursor is ahead of the live stream");
    }

    if (!this.canReplay(stream, afterSequence)) {
      throw new ReplayUnavailableError("The requested events are no longer available");
    }

    const events = stream.events
      .filter((stored) => stored.sequence > afterSequence)
      .map((stored) => stored.event);
    const fromSequence = afterSequence + 1;
    const toSequence = stream.lastSequence;
    const subscription = this.createSubscription(
      stream,
      subscriptionId,
      clientId,
      stream.lastSequence,
      callbacks,
      false,
    );

    return {
      subscription,
      replay: { fromSequence, toSequence, events },
    };
  }

  activate(subscriptionId: string): void {
    const subscription = this.subscriptions.get(subscriptionId);

    if (!subscription || subscription.closed) {
      return;
    }

    subscription.active = true;
    this.flush(subscription);
  }

  unsubscribe(subscriptionId: string): boolean {
    const subscription = this.subscriptions.get(subscriptionId);

    if (!subscription) {
      return false;
    }

    this.removeSubscription(subscription);
    return true;
  }

  removeClient(clientId: string): void {
    for (const subscription of [...this.subscriptions.values()]) {
      if (subscription.clientId === clientId) {
        this.removeSubscription(subscription);
      }
    }
  }

  getLatestSequence(identity: BrowserStreamIdentity): number | undefined {
    return this.streams.get(browserStreamKey(identity))?.lastSequence;
  }

  getStreamIdentity(
    instanceId: string,
    sessionId: string,
    generation: number,
  ): BrowserStreamIdentity {
    return this.identityOf({ instanceId, sessionId, generation });
  }

  clear(): void {
    for (const stream of this.streams.values()) {
      for (const subscription of [...stream.subscriptions]) {
        this.resyncSubscription(
          subscription,
          "daemon_restart",
          "The daemon event stream was reset",
        );
      }
    }

    this.streams.clear();
    this.subscriptions.clear();
  }

  private createSubscription(
    stream: StreamState,
    id: string,
    clientId: string,
    cursor: number,
    callbacks: BrokerSubscriptionCallbacks,
    active: boolean,
  ): BrokerSubscription {
    const subscription: SubscriptionState = {
      id,
      clientId,
      stream: stream.identity,
      cursor,
      active,
      closed: false,
      callbacks,
      streamState: stream,
    };

    stream.subscriptions.add(subscription);
    this.subscriptions.set(id, subscription);

    return subscription;
  }

  private deliverLive(subscription: SubscriptionState, stored: StoredEvent): void {
    if (!subscription.active || subscription.closed) {
      return;
    }

    if (stored.sequence <= subscription.cursor) {
      return;
    }

    if (stored.sequence !== subscription.cursor + 1) {
      this.resyncSubscription(
        subscription,
        "replay_gap",
        "The live event stream skipped a sequence",
      );
      return;
    }

    this.deliver(subscription, stored.event);
  }

  private flush(subscription: SubscriptionState): void {
    const stream = subscription.streamState;
    const events = stream.events.filter((stored) => stored.sequence > subscription.cursor);

    if (events.length > 0) {
      const first = events[0];

      if (!first || first.sequence !== subscription.cursor + 1) {
        this.resyncSubscription(
          subscription,
          "buffer_unavailable",
          "Events were evicted before the subscription became live",
        );
        return;
      }
    }

    if (stream.gaps.some((gap) => gap.toSequence > subscription.cursor)) {
      this.resyncSubscription(
        subscription,
        "replay_gap",
        "The event stream contains an unrecoverable gap",
      );
      return;
    }

    for (const stored of events) {
      if (subscription.closed || !subscription.active) {
        return;
      }

      if (stored.sequence !== subscription.cursor + 1) {
        this.resyncSubscription(subscription, "replay_gap", "The event stream is not contiguous");
        return;
      }

      this.deliver(subscription, stored.event);
    }
  }

  private deliver(subscription: SubscriptionState, event: BrowserStreamEvent): void {
    try {
      subscription.callbacks.deliver(event);
      subscription.cursor = event.sequence;
    } catch {
      this.removeSubscription(subscription);
    }
  }

  private resyncSubscription(
    subscription: SubscriptionState,
    reason: BrowserResyncReason,
    message?: string,
  ): void {
    if (subscription.closed) {
      return;
    }

    this.removeSubscription(subscription);

    try {
      subscription.callbacks.resync(reason, message);
    } catch {
      // The transport will clean up the connection.
    }
  }

  private removeSubscription(subscription: SubscriptionState): void {
    if (subscription.closed) {
      return;
    }

    subscription.closed = true;
    subscription.active = false;
    subscription.streamState.subscriptions.delete(subscription);
    this.subscriptions.delete(subscription.id);
  }

  private dropStream(key: string, reason: BrowserResyncReason, message: string): void {
    const stream = this.streams.get(key);

    if (!stream) {
      return;
    }

    for (const subscription of [...stream.subscriptions]) {
      this.resyncSubscription(subscription, reason, message);
    }

    this.streams.delete(key);
  }

  private requireStream(identity: BrowserStreamIdentity): StreamState {
    const key = browserStreamKey(identity);
    const stream = this.streams.get(key);

    if (!stream) {
      throw new ReplayUnavailableError("No event stream is available for this session");
    }

    if (
      stream.identity.instanceId !== identity.instanceId ||
      stream.identity.sessionId !== identity.sessionId ||
      stream.identity.generation !== identity.generation ||
      stream.identity.daemonInstanceId !== identity.daemonInstanceId
    ) {
      throw new ReplayUnavailableError("The stream identity does not match");
    }

    return stream;
  }

  private canReplay(stream: StreamState, afterSequence: number): boolean {
    if (afterSequence === stream.lastSequence) {
      return true;
    }

    if (afterSequence > stream.lastSequence || stream.events.length === 0) {
      return false;
    }

    const first = stream.events[0];

    if (!first || first.sequence > afterSequence + 1) {
      return false;
    }

    return !stream.gaps.some((gap) => gap.toSequence > afterSequence);
  }

  private evict(stream: StreamState): void {
    while (stream.events.length > this.maxEvents || stream.bytes > this.maxBytes) {
      const removed = stream.events.shift();

      if (!removed) {
        return;
      }

      stream.bytes -= removed.bytes;
    }
  }

  private enforceStreamLimit(): void {
    if (this.streams.size < this.maxStreams) {
      return;
    }

    const oldest = [...this.streams.values()].sort(
      (left, right) => left.lastEventAt - right.lastEventAt,
    )[0];

    if (oldest) {
      this.dropStream(oldest.key, "buffer_unavailable", "The session event buffer was evicted");
    }
  }
}

function assertPositive(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}
