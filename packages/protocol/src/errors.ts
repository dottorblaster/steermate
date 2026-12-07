import { z } from "zod";

export const WireErrorCodeSchema = z.enum([
  "invalid_message",
  "invalid_handshake",
  "unsupported_protocol_version",
  "invalid_json",
  "invalid_encoding",
  "message_too_large",
  "buffer_limit_exceeded",
  "incomplete_frame",
  "unknown_command",
  "invalid_session_identity",
  "request_timeout",
  "connection_closed",
  "connection_failed",
  "outbound_queue_overflow",
  "internal_error",
  "invalid_configuration",
  "runtime_directory_invalid",
  "daemon_already_running",
  "daemon_unavailable",
  "daemon_start_failed",
  "daemon_stop_failed",
  "daemon_incompatible",
  "registration_conflict",
  "registration_not_found",
  "registration_owner_mismatch",
  "stale_session_generation",
  "command_not_available",
  "heartbeat_timeout",
  "sharing_disabled",
  "control_disabled",
  "session_not_active",
  "agent_busy",
  "agent_idle",
  "snapshot_too_large",
  "not_authenticated",
  "not_authorized",
  "invalid_origin",
  "invalid_host",
  "pairing_invalid",
  "pairing_expired",
  "pairing_rate_limited",
  "subscription_not_found",
  "subscription_limit_exceeded",
  "replay_gap",
  "resync_required",
  "slow_consumer",
  "too_many_connections",
  "rate_limited",
  "request_body_too_large",
]);

export type WireErrorCode = z.infer<typeof WireErrorCodeSchema>;

export const WireErrorSchema = z
  .object({
    code: WireErrorCodeSchema,
    message: z.string().min(1).max(500),
  })
  .strict();

export type WireError = z.infer<typeof WireErrorSchema>;

export interface ProtocolErrorOptions {
  cause?: unknown;
  requestId?: string;
}

export class ProtocolError extends Error {
  readonly code: WireErrorCode;
  readonly requestId: string | undefined;

  constructor(code: WireErrorCode, message: string, options: ProtocolErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "ProtocolError";
    this.code = code;
    this.requestId = options.requestId;
  }

  toWireError(): WireError {
    const message = this.message.trim().length > 0 ? this.message.slice(0, 500) : this.code;
    return { code: this.code, message };
  }

  static fromWire(error: WireError, requestId?: string): ProtocolError {
    return new ProtocolError(error.code, error.message, { requestId });
  }
}

export function toProtocolError(
  error: unknown,
  code: WireErrorCode,
  message: string,
): ProtocolError {
  if (error instanceof ProtocolError) {
    return error;
  }

  return new ProtocolError(code, message, { cause: error });
}
