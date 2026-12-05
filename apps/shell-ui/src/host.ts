import type { Command, Event, Host } from "@melon/bridge";

declare global {
  interface Window {
    /** Provided to WebUI pages with a message handler. */
    chrome?: { send?: (message: string, args: unknown[]) => void };
    /** The native shell calls this with each event. */
    melonEvent?: (event: Event) => void;
  }
}

/**
 * The native shell over WebUI messaging. Outside it (the Vite dev server) commands only go to the console, so the UI
 * can be worked on in any browser.
 */
export function createHost(): Host {
  const listeners = new Set<(event: Event) => void>();
  window.melonEvent = (event) => listeners.forEach((listener) => listener(event));
  const send = window.chrome?.send?.bind(window.chrome);
  return {
    send(command: Command) {
      if (send) send("melon", [command]);
      else console.debug("host", command);
    },
    listen(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}
