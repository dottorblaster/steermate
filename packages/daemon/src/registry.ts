import {
  ProtocolError,
  SessionIdentitySchema,
  SessionInfoSchema,
  type ConnectionId,
  type SessionIdentity,
  type SessionInfo,
} from "@steermate/protocol";

export interface RegisteredSession {
  session: SessionInfo;
  connectionId: ConnectionId;
  registeredAt: number;
  updatedAt: number;
  lastHeartbeatAt: number;
  heartbeatCount: number;
  shared: boolean;
  control: boolean;
}

export interface RegisterSessionResult {
  created: boolean;
  updated: boolean;
  record: RegisteredSession;
}

export interface SessionRegistryOptions {
  now?: () => number;
}

export class SessionRegistry {
  private readonly records = new Map<string, RegisteredSession>();
  private readonly connectionIndex = new Map<string, Set<string>>();
  private readonly now: () => number;

  constructor(options: SessionRegistryOptions = {}) {
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.records.size;
  }

  register(
    connectionId: ConnectionId,
    session: SessionInfo,
    now = this.now(),
  ): RegisterSessionResult {
    const validatedSession = SessionInfoSchema.parse(session);
    const existing = this.records.get(validatedSession.instanceId);

    if (existing) {
      if (existing.connectionId !== connectionId) {
        throw new ProtocolError(
          "registration_owner_mismatch",
          "The instance is registered to another live connection",
        );
      }

      if (validatedSession.generation < existing.session.generation) {
        throw new ProtocolError(
          "stale_session_generation",
          "Registration generation is older than the owned session generation",
        );
      }

      if (
        validatedSession.generation === existing.session.generation &&
        validatedSession.sessionId !== existing.session.sessionId
      ) {
        throw new ProtocolError(
          "registration_conflict",
          "Changing the session binding requires a newer generation",
        );
      }

      existing.session = validatedSession;
      existing.updatedAt = now;
      existing.lastHeartbeatAt = now;

      return { created: false, updated: true, record: cloneRecord(existing) };
    }

    const record: RegisteredSession = {
      session: validatedSession,
      connectionId,
      registeredAt: now,
      updatedAt: now,
      lastHeartbeatAt: now,
      heartbeatCount: 0,
      shared: false,
      control: false,
    };

    this.records.set(validatedSession.instanceId, record);
    this.addToConnectionIndex(connectionId, validatedSession.instanceId);

    return { created: true, updated: false, record: cloneRecord(record) };
  }

  update(
    connectionId: ConnectionId,
    session: SessionInfo,
    now = this.now(),
  ): RegisterSessionResult {
    if (!this.records.has(session.instanceId)) {
      throw new ProtocolError("registration_not_found", "No registration exists for the instance");
    }

    return this.register(connectionId, session, now);
  }

  unregister(
    connectionId: ConnectionId,
    target: SessionIdentity,
    now = this.now(),
  ): RegisteredSession {
    const validatedTarget = SessionIdentitySchema.parse(target);
    const record = this.requireOwnedRecord(connectionId, validatedTarget);

    if (validatedTarget.sessionId !== record.session.sessionId) {
      throw new ProtocolError(
        "invalid_session_identity",
        "Unregistration target session does not match the registration",
      );
    }

    if (validatedTarget.generation !== record.session.generation) {
      throw new ProtocolError(
        "stale_session_generation",
        "Unregistration target generation does not match the registration",
      );
    }

    this.removeRecord(record);
    record.updatedAt = now;
    return cloneRecord(record);
  }

  heartbeat(
    connectionId: ConnectionId,
    target: SessionIdentity,
    now = this.now(),
  ): { record: RegisteredSession; receivedAt: number } {
    const validatedTarget = SessionIdentitySchema.parse(target);
    const record = this.requireOwnedRecord(connectionId, validatedTarget);

    if (validatedTarget.sessionId !== record.session.sessionId) {
      throw new ProtocolError(
        "invalid_session_identity",
        "Heartbeat target session does not match the registration",
      );
    }

    if (validatedTarget.generation !== record.session.generation) {
      throw new ProtocolError(
        "stale_session_generation",
        "Heartbeat target generation does not match the registration",
      );
    }

    record.lastHeartbeatAt = now;
    record.heartbeatCount += 1;
    return { record: cloneRecord(record), receivedAt: now };
  }

  setSharing(
    connectionId: ConnectionId,
    target: SessionIdentity,
    shared: boolean,
    control: boolean,
    now = this.now(),
  ): RegisteredSession {
    const validatedTarget = SessionIdentitySchema.parse(target);
    const record = this.requireOwnedRecord(connectionId, validatedTarget);

    if (validatedTarget.sessionId !== record.session.sessionId) {
      throw new ProtocolError(
        "invalid_session_identity",
        "Sharing target session does not match the registration",
      );
    }

    if (validatedTarget.generation !== record.session.generation) {
      throw new ProtocolError(
        "stale_session_generation",
        "Sharing target generation does not match the registration",
      );
    }

    if (!shared && control) {
      throw new ProtocolError(
        "registration_conflict",
        "Remote control cannot be enabled without sharing",
      );
    }

    record.shared = shared;
    record.control = control;
    record.updatedAt = now;
    return cloneRecord(record);
  }

  removeConnection(connectionId: ConnectionId): RegisteredSession[] {
    const instanceIds = this.connectionIndex.get(String(connectionId));

    if (!instanceIds) {
      return [];
    }

    const removed: RegisteredSession[] = [];

    for (const instanceId of [...instanceIds]) {
      const record = this.records.get(instanceId);

      if (record) {
        this.records.delete(instanceId);
        removed.push(cloneRecord(record));
      }
    }

    this.connectionIndex.delete(String(connectionId));
    return removed;
  }

  expireStale(now: number, timeoutMs: number): RegisteredSession[] {
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError("timeoutMs must be a positive integer");
    }

    const expired: RegisteredSession[] = [];

    for (const record of [...this.records.values()]) {
      if (now - record.lastHeartbeatAt > timeoutMs) {
        this.removeRecord(record);
        expired.push(cloneRecord(record));
      }
    }

    return expired;
  }

  find(instanceId: string): RegisteredSession | undefined {
    const record = this.records.get(instanceId);
    return record ? cloneRecord(record) : undefined;
  }

  list(): SessionInfo[] {
    return this.sortedRecords().map((record) => ({ ...record.session }));
  }

  listRecords(): RegisteredSession[] {
    return this.sortedRecords().map(cloneRecord);
  }

  clear(): void {
    this.records.clear();
    this.connectionIndex.clear();
  }

  private requireOwnedRecord(
    connectionId: ConnectionId,
    target: SessionIdentity,
  ): RegisteredSession {
    const record = this.records.get(target.instanceId);

    if (!record) {
      throw new ProtocolError("registration_not_found", "No registration exists for the instance");
    }

    if (record.connectionId !== connectionId) {
      throw new ProtocolError(
        "registration_owner_mismatch",
        "The registration belongs to another connection",
      );
    }

    return record;
  }

  private removeRecord(record: RegisteredSession): void {
    this.records.delete(record.session.instanceId);
    const instanceIds = this.connectionIndex.get(String(record.connectionId));

    if (instanceIds) {
      instanceIds.delete(record.session.instanceId);

      if (instanceIds.size === 0) {
        this.connectionIndex.delete(String(record.connectionId));
      }
    }
  }

  private addToConnectionIndex(connectionId: ConnectionId, instanceId: string): void {
    const key = String(connectionId);
    let instanceIds = this.connectionIndex.get(key);

    if (!instanceIds) {
      instanceIds = new Set();
      this.connectionIndex.set(key, instanceIds);
    }

    instanceIds.add(instanceId);
  }

  private sortedRecords(): RegisteredSession[] {
    return [...this.records.values()].sort((left, right) => {
      if (left.session.startedAt === right.session.startedAt) {
        return left.session.instanceId.localeCompare(right.session.instanceId);
      }

      return left.session.startedAt - right.session.startedAt;
    });
  }
}

function cloneRecord(record: RegisteredSession): RegisteredSession {
  return { ...record, session: { ...record.session } };
}
