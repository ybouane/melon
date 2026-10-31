/**
 * Secrets module — RPC surface over the secret store (PLAN.md §2.5, §7.4). Values are encrypted at rest
 * (AES-256-GCM, master key in the macOS Keychain via the shell — see secrets-store.ts). `secrets.list`
 * returns NAMES only, never values; the agent layer reads the decrypted values directly from the store to
 * inject them as env into agent processes (local + remote).
 */
import type { CoreContext } from "../ctx.js";
import type { CoreModule, ModuleFactory } from "./module.js";
import { assertSecretName, deleteSecret, getSecret, listSecretNames, setSecret } from "../secrets-store.js";

export const secretsModule: ModuleFactory = (ctx: CoreContext): CoreModule => ({
  name: "secrets",
  handlers: {
    "secrets.list": () => ({ names: listSecretNames(ctx.config.home) }),
    "secrets.get": ({ name }) => ({ value: getSecret(ctx.config.home, name) }),
    "secrets.set": ({ name, value }) => {
      assertSecretName(name);
      if (typeof value !== "string" || value.length > 1024 * 1024) throw new Error("invalid secret value");
      setSecret(ctx.config.home, name, value);
    },
    "secrets.delete": ({ name }) => {
      deleteSecret(ctx.config.home, name);
    },
  },
});
