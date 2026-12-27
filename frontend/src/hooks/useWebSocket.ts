import { useClientState } from "./useCommunication";

/** The signaling connection and what it tells us about other operators. */
export function useWebSocket() {
  const status = useClientState((state) => state.socket);
  const operators = useClientState((state) => state.operators);
  return { status, isConnected: status === "connected", operators };
}
