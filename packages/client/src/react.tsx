/**
 * React bindings for the CommanderClient — a context provider and hooks the panes use to
 * read Core state and emit intents (PLAN.md §2.3: views are mostly presentational).
 */
import {
  createContext,
  createElement,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import type { CoreEventName, CoreEventPayload } from "@commander/rpc-protocol";
import { CommanderClient, type ClientOptions } from "./client.js";

const ClientContext = createContext<CommanderClient | null>(null);
const ConnectedContext = createContext<boolean>(false);

export function ClientProvider(props: { options?: ClientOptions; children: ReactNode }): ReactNode {
  const [connected, setConnected] = useState(false);
  const clientRef = useRef<CommanderClient | null>(null);
  if (!clientRef.current) {
    clientRef.current = new CommanderClient({ ...props.options, onStatusChange: setConnected });
  }
  useEffect(() => {
    const client = clientRef.current!;
    client.connect();
    return () => client.close();
  }, []);
  return createElement(
    ClientContext.Provider,
    { value: clientRef.current },
    createElement(ConnectedContext.Provider, { value: connected }, props.children),
  );
}

export function useClient(): CommanderClient {
  const client = useContext(ClientContext);
  if (!client) throw new Error("useClient must be used within <ClientProvider>");
  return client;
}

export function useConnected(): boolean {
  return useContext(ConnectedContext);
}

/** Subscribe to a Core→view event for the component's lifetime. */
export function useCoreEvent<E extends CoreEventName>(event: E, handler: (payload: CoreEventPayload<E>) => void): void {
  const client = useClient();
  const ref = useRef(handler);
  ref.current = handler;
  useEffect(() => client.on(event, (p) => ref.current(p)), [client, event]);
}
