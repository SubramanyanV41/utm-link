import type { SessionView } from "../types/communication";
import { useClientState } from "./useCommunication";

/** Peer-to-peer sessions: `active` ones, and all including those that ended. */
export function useWebRTC() {
  const sessions = useClientState((state) => state.sessions);
  const selectedId = useClientState((state) => state.selectedSessionId);
  const selected = sessions.find((session) => session.id === selectedId) ?? null;
  const active = sessions.filter((session) => session.endedAt === null);
  return { sessions, active, connected: active.filter(isSecure), selected };
}

/**
 * True only if the browser itself reports an established, encrypted connection
 * with an open channel. Signaling success alone never makes this true.
 */
export function isSecure(session: SessionView): boolean {
  const { connectionState, channelState, dtlsState } = session.diagnostics;
  return (
    connectionState === "connected" &&
    channelState === "open" &&
    // "connected" already implies DTLS; not every browser reports it separately.
    (dtlsState === null || dtlsState === "connected")
  );
}
