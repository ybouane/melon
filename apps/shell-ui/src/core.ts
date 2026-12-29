import type { CoreMethod, CoreReply, Host } from "@melon/bridge";
import { t } from "@melon/i18n";

/** A Core call through the native shell. Rejects when the Core refuses, can't be reached, or doesn't answer. */
export function callCore<T>(host: Host, method: CoreMethod, params?: object, timeout = 10_000): Promise<T> {
  const id = crypto.randomUUID();
  return new Promise<T>((resolve, reject) => {
    const done = (reply?: CoreReply) => {
      clearTimeout(timer);
      stop();
      if (reply?.ok) resolve(reply.result as T);
      else reject(new Error(reply?.error?.message ?? t("The Core is not answering")));
    };
    const timer = setTimeout(done, timeout);
    const stop = host.listen((event) => {
      if (event.type === "core.result" && event.id === id) done(event.reply);
    });
    host.send({ type: "core.call", id, method, params });
  });
}
