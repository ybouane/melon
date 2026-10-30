/**
 * The environment's OUTBOUND control channel to the control plane (a WebSocket the Core opens; no inbound port).
 * It carries only identity/bootstrap messages — never application traffic.
 *   server -> {t:"challenge", nonce}
 *   agent  -> {t:"auth", environmentId, nonce, signature}   signature = Ed25519(envKey, `melon-control|<envId>|<nonce>`)
 *   server -> {t:"ready"}
 *   server -> {t:"bootstrap.request", id, clientPublicKey, sub, deviceName}
 *   agent  -> {t:"bootstrap.response", id, token, expiresAt} | {t:"bootstrap.error", id, message}
 */
export const controlMessage = (envId: string, nonce: string): string => `melon-control|${envId}|${nonce}`;
export const registerMessage = (envId: string, nonce: string, sub: string): string => `melon-register|${envId}|${nonce}|${sub}`;
export const recoverMessage = (envId: string, nonce: string): string => `melon-recover|${envId}|${nonce}`;

export type ServerMsg =
  | { t: "challenge"; nonce: string }
  | { t: "ready" }
  | { t: "bootstrap.request"; id: string; clientPublicKey: string; sub: string; deviceName: string }
  | { t: "error"; message: string };
export type AgentMsg =
  | { t: "auth"; environmentId: string; nonce: string; signature: string }
  | { t: "bootstrap.response"; id: string; token: string; expiresAt: number }
  | { t: "bootstrap.error"; id: string; message: string }
  | { t: "ping" };
