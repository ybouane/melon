/**
 * Typed errors of the Melon Cloud client. A `CloudError` is an `RpcError` (so it crosses the RPC bridge with a code and
 * `retryable`), carrying the HTTP status and Melon Cloud's own snake_case code in `details`.
 */
import { RpcError, type RpcErrorCode } from "@melon/rpc-protocol";

export class CloudError extends RpcError {
  /** HTTP status; 0 = never reached the service (offline, not configured, signed out). */
  readonly status: number;
  /** Melon Cloud's `error.code` ("invalid_code", "clock_skew", …) or a local one ("offline", "not_configured", "signed_out"). */
  readonly cloudCode: string;
  readonly retryAfterMs?: number;

  constructor(status: number, cloudCode: string, message: string, retryAfterMs?: number) {
    super(rpcCodeFor(status, cloudCode), message, { status, cloudCode, ...(retryAfterMs ? { retryAfterMs } : {}) });
    this.name = "CloudError";
    this.status = status;
    this.cloudCode = cloudCode;
    this.retryAfterMs = retryAfterMs;
  }

  static offline(): CloudError {
    return new CloudError(0, "offline", "Melon Cloud can't be reached. Check your connection.");
  }
  static notConfigured(): CloudError {
    return new CloudError(0, "not_configured", "Melon Cloud isn't set up in this build.");
  }
  static signedOut(): CloudError {
    return new CloudError(401, "signed_out", "Sign in to Melon first.");
  }

  /** The service refused this build (unknown version, bad signature, clock off), not the account: never a reason to sign out. */
  get isBuildRefusal(): boolean {
    return this.status === 426 || ["client_unverified", "clock_skew", "invalid_build_signature", "unsupported_version"].includes(this.cloudCode);
  }
  get isOffline(): boolean {
    return this.cloudCode === "offline";
  }
}

function rpcCodeFor(status: number, cloudCode: string): RpcErrorCode {
  if (cloudCode === "not_configured") return "unavailable";
  if (cloudCode === "offline") return "unavailable";
  if (cloudCode === "signed_out") return "unauthenticated";
  switch (status) {
    case 400:
      return "invalid_params";
    case 401:
      return "unauthenticated";
    case 403:
      return "permission_denied";
    case 404:
      return "not_found";
    case 409:
      return "conflict";
    case 426:
      return "version_mismatch";
    case 429:
      return "rate_limited";
    default:
      return "unavailable";
  }
}
