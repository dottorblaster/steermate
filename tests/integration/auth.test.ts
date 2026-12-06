import { describe, expect, it } from "vitest";

import { AuthManager } from "@steermate/daemon";

describe("browser authentication manager", () => {
  it("consumes pairing codes atomically and enforces single use", () => {
    const auth = new AuthManager({
      sessionTtlMs: 10_000,
      pairingTtlMs: 10_000,
      maxPairingAttempts: 5,
    });
    const grant = auth.createPairing(["read", "control"]);
    const results = [];

    for (let index = 0; index < 2; index += 1) {
      try {
        results.push(auth.redeem(grant.code));
      } catch (error) {
        results.push(error);
      }
    }

    expect(results.filter((result) => result instanceof Error)).toHaveLength(1);
    expect(auth.activeSessionCount).toBe(1);
  });

  it("validates CSRF tokens and revokes sessions", () => {
    const auth = new AuthManager({
      sessionTtlMs: 10_000,
      pairingTtlMs: 10_000,
      maxPairingAttempts: 5,
    });
    const revoked: string[] = [];
    auth.onRevoked((hash, reason) => revoked.push(`${hash}:${reason}`));
    const grant = auth.createPairing();
    const redeemed = auth.redeem(grant.code);

    expect(auth.validateCsrf(redeemed.session, redeemed.session.csrfToken)).toBe(true);
    expect(auth.validateCsrf(redeemed.session, "wrong")).toBe(false);
    expect(auth.authenticate(redeemed.token)?.capabilities).toEqual(["read", "control"]);

    expect(auth.revokeToken(redeemed.token, "logout")).toBe(true);
    expect(auth.authenticate(redeemed.token)).toBeUndefined();
    expect(revoked[0]).toContain(":logout");
  });

  it("expires sessions and pairing codes deterministically", () => {
    let now = 1_000;
    const auth = new AuthManager({
      now: () => now,
      sessionTtlMs: 100,
      pairingTtlMs: 50,
      maxPairingAttempts: 2,
    });
    const pairing = auth.createPairing();
    now = 1_051;
    expect(() => auth.redeem(pairing.code)).toThrowError(
      expect.objectContaining({ code: "pairing_invalid" }),
    );

    const valid = auth.createPairing();
    const redeemed = auth.redeem(valid.code);
    now = 1_200;
    expect(() => auth.authenticate(redeemed.token)).not.toThrow();
    expect(auth.authenticate(redeemed.token)).toBeUndefined();
    expect(auth.activeSessionCount).toBe(0);
  });

  it("accepts a valid code after unrelated invalid guesses", () => {
    const auth = new AuthManager({
      sessionTtlMs: 10_000,
      pairingTtlMs: 10_000,
      maxPairingAttempts: 2,
    });
    const grant = auth.createPairing();
    const key = grant.code;
    const wrong = key.endsWith("A") ? `${key.slice(0, -1)}B` : `${key.slice(0, -1)}A`;

    expect(() => auth.redeem(wrong)).toThrowError(
      expect.objectContaining({ code: "pairing_invalid" }),
    );
    expect(auth.redeem(key).session.capabilities).toEqual(["read", "control"]);
  });
});
