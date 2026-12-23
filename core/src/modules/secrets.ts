/**
 * Secrets module — RPC surface over the secret store. Values are encrypted at rest
 * (AES-256-GCM, master key in the macOS Keychain via the shell — see secrets-store.ts). `secrets.list`
 * returns NAMES only, never values; the agent layer reads the decrypted values directly from the store to
 * inject them as env into agent processes (local + remote).
 */
import { RpcError } from "@melon/rpc-protocol";
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { assertSecretName, deleteSecret, getSecret, listSecretNames, setSecret } from "../secrets-store.js";

/** Melon's own keys and tokens (`melon.*`: device keys, the cloud session and account key) are never read, written or deleted over RPC. */
const internal = (name: unknown): boolean => typeof name === "string" && name.startsWith("melon.");

export const secretsModule: ModuleFactory = (ctx: CoreContext): CoreModule => ({
  name: "secrets",
  handlers: {
    "secrets.list": () => ({ names: listSecretNames(ctx.config.home).filter((n) => !internal(n)) }),
    "secrets.get": ({ name }) => ({ value: internal(name) ? null : getSecret(ctx.config.home, name) }),
    "secrets.set": ({ name, value }) => {
      assertSecretName(name);
      if (typeof value !== "string" || value.length > 1024 * 1024) throw new Error("invalid secret value");
      setSecret(ctx.config.home, name, value);
    },
    "secrets.delete": ({ name }) => {
      if (internal(name)) throw new RpcError("permission_denied", "Melon's own keys can't be deleted here");
      deleteSecret(ctx.config.home, name);
    },
  },
});
