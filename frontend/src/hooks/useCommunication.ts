import { createContext, useContext, useSyncExternalStore } from "react";
import type { CommunicationClient } from "../services/client";
import type { CommunicationState } from "../types/communication";

export const ClientContext = createContext<CommunicationClient | null>(null);

export function useClient(): CommunicationClient {
  const client = useContext(ClientContext);
  if (!client) throw new Error("useClient needs a ClientContext provider");
  return client;
}

/** Subscribe to one part of the state. The selector must not build new objects. */
export function useClientState<T>(selector: (state: CommunicationState) => T): T {
  const client = useClient();
  return useSyncExternalStore(client.subscribe, () => selector(client.getState()));
}
