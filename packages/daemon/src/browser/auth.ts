import { createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from "node:crypto";

import {
  BrowserCapabilitiesSchema,
  ProtocolError,
  type BrowserCapability,
} from "@steermate/protocol";

export const PAIRING_CODE_LENGTH = 10;
const MAX_ACTIVE_PAIRINGS = 64;
const MAX_AUTH_SESSIONS = 256;
const PAIRING_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export interface AuthManagerOptions {
  now?: () => number;
  randomBytes?: (size: number) => Buffer;
  sessionTtlMs: number;
  pairingTtlMs: number;
  maxPairingAttempts: number;
}

export interface PairingGrant {
  code: string;
  expiresAt: number;
  capabilities: BrowserCapability[];
}

interface PairingRecord {
  expiresAt: number;
  capabilities: BrowserCapability[];
  attempts: number;
}

export interface BrowserAuthSession {
  tokenHash: string;
  capabilities: BrowserCapability[];
  csrfToken: string;
  createdAt: number;
  expiresAt: number;
  lastSeenAt: number;
}

export interface RedeemedSession {
  token: string;
  session: BrowserAuthSession;
}

export type AuthRevocationReason = "logout" | "expired" | "revoked";

export type AuthRevocationListener = (tokenHash: string, reason: AuthRevocationReason) => void;

export class AuthManager {
  private readonly now: () => number;
  private readonly randomBytes: (size: number) => Buffer;
  private readonly sessionTtlMs: number;
  private readonly pairingTtlMs: number;
  private readonly maxPairingAttempts: number;
  private readonly pairings = new Map<string, PairingRecord>();
  private readonly sessions = new Map<string, BrowserAuthSession>();
  private readonly revocationListeners = new Set<AuthRevocationListener>();

  constructor(options: AuthManagerOptions) {
    this.now = options.now ?? Date.now;
    this.randomBytes = options.randomBytes ?? nodeRandomBytes;
    this.sessionTtlMs = options.sessionTtlMs;
    this.pairingTtlMs = options.pairingTtlMs;
    this.maxPairingAttempts = options.maxPairingAttempts;

    assertPositive(this.sessionTtlMs, "sessionTtlMs");
    assertPositive(this.pairingTtlMs, "pairingTtlMs");
    assertPositive(this.maxPairingAttempts, "maxPairingAttempts");
  }

  get activeSessionCount(): number {
    return this.sessions.size;
  }

  createPairing(capabilities: BrowserCapability[] = ["read", "control"]): PairingGrant {
    const validated = BrowserCapabilitiesSchema.parse(capabilities);
    const now = this.now();
    this.prunePairings(now);

    if (this.pairings.size >= MAX_ACTIVE_PAIRINGS) {
      const oldest = this.pairings.keys().next().value as string | undefined;

      if (oldest !== undefined) {
        this.pairings.delete(oldest);
      }
    }

    let code: string;

    do {
      code = generatePairingCode(this.randomBytes);
    } while (this.pairings.has(hashSecret(normalizePairingCode(code))));

    const expiresAt = now + this.pairingTtlMs;
    this.pairings.set(hashSecret(normalizePairingCode(code)), {
      expiresAt,
      capabilities: [...validated],
      attempts: 0,
    });

    return { code, expiresAt, capabilities: [...validated] };
  }

  redeem(code: string): RedeemedSession {
    const normalized = normalizePairingCode(code);

    if (!/^[A-Z0-9]{10}$/.test(normalized)) {
      throw new ProtocolError("pairing_invalid", "The pairing code is invalid or expired");
    }

    const key = hashSecret(normalized);
    const record = this.pairings.get(key);
    const now = this.now();

    if (!record || record.expiresAt <= now) {
      if (record) {
        this.pairings.delete(key);
      }

      throw new ProtocolError("pairing_invalid", "The pairing code is invalid or expired");
    }

    record.attempts += 1;

    if (record.attempts > this.maxPairingAttempts) {
      this.pairings.delete(key);
      throw new ProtocolError("pairing_rate_limited", "Too many pairing attempts");
    }

    this.pairings.delete(key);
    return this.createSession(record.capabilities, now);
  }

  authenticate(token: string | undefined): BrowserAuthSession | undefined {
    if (!token) {
      return undefined;
    }

    const tokenHash = hashSecret(token);
    const session = this.sessions.get(tokenHash);

    if (!session) {
      return undefined;
    }

    const now = this.now();

    if (session.expiresAt <= now) {
      this.revokeHash(tokenHash, "expired");
      return undefined;
    }

    session.lastSeenAt = now;
    return cloneSession(session);
  }

  validateCsrf(session: BrowserAuthSession, value: string | undefined): boolean {
    if (!value) {
      return false;
    }

    const expected = Buffer.from(session.csrfToken, "utf8");
    const actual = Buffer.from(value, "utf8");

    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  revokeToken(token: string, reason: AuthRevocationReason = "logout"): boolean {
    return this.revokeHash(hashSecret(token), reason);
  }

  revokeAll(reason: AuthRevocationReason = "revoked"): void {
    for (const tokenHash of [...this.sessions.keys()]) {
      this.revokeHash(tokenHash, reason);
    }
  }

  sweep(): void {
    const now = this.now();

    for (const [tokenHash, session] of [...this.sessions]) {
      if (session.expiresAt <= now) {
        this.revokeHash(tokenHash, "expired");
      }
    }

    this.prunePairings(now);
  }

  onRevoked(listener: AuthRevocationListener): () => void {
    this.revocationListeners.add(listener);
    return () => {
      this.revocationListeners.delete(listener);
    };
  }

  private createSession(capabilities: BrowserCapability[], now: number): RedeemedSession {
    this.sweep();

    if (this.sessions.size >= MAX_AUTH_SESSIONS) {
      const oldest = [...this.sessions.entries()].sort(
        (left, right) => left[1].createdAt - right[1].createdAt,
      )[0];

      if (oldest) {
        this.revokeHash(oldest[0], "revoked");
      }
    }

    const token = this.randomBytes(32).toString("base64url");
    const tokenHash = hashSecret(token);
    const session: BrowserAuthSession = {
      tokenHash,
      capabilities: [...capabilities],
      csrfToken: this.randomBytes(24).toString("base64url"),
      createdAt: now,
      expiresAt: now + this.sessionTtlMs,
      lastSeenAt: now,
    };
    this.sessions.set(tokenHash, session);

    return { token, session: cloneSession(session) };
  }

  private revokeHash(tokenHash: string, reason: AuthRevocationReason): boolean {
    if (!this.sessions.delete(tokenHash)) {
      return false;
    }

    for (const listener of this.revocationListeners) {
      try {
        listener(tokenHash, reason);
      } catch {
        // Revocation listeners must not prevent other sessions from being revoked.
      }
    }

    return true;
  }

  private prunePairings(now: number): void {
    for (const [key, record] of this.pairings) {
      if (record.expiresAt <= now) {
        this.pairings.delete(key);
      }
    }
  }
}

export function hashSecret(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function normalizePairingCode(value: string): string {
  return value.trim().toUpperCase().replace(/[\s-]/g, "");
}

export function formatPairingCode(code: string): string {
  const normalized = normalizePairingCode(code);
  return `${normalized.slice(0, 5)}-${normalized.slice(5)}`;
}

function generatePairingCode(random: (size: number) => Buffer): string {
  const bytes = random(PAIRING_CODE_LENGTH);
  let code = "";

  for (let index = 0; index < PAIRING_CODE_LENGTH; index += 1) {
    const byte = bytes[index] ?? 0;
    code += PAIRING_ALPHABET[byte % PAIRING_ALPHABET.length];
  }

  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

function cloneSession(session: BrowserAuthSession): BrowserAuthSession {
  return { ...session, capabilities: [...session.capabilities] };
}

function assertPositive(value: number, name: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive integer`);
  }
}
