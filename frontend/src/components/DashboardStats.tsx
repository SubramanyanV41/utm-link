import type { ReactNode } from "react";
import { useClientState } from "../hooks/useCommunication";
import { useWebRTC } from "../hooks/useWebRTC";
import { useWebSocket } from "../hooks/useWebSocket";
import { PhaseStatus, SocketStatusLabel } from "./ConnectionStatus";

function Stat({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="bg-panel px-4 py-3">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-1 flex min-h-8 items-center text-2xl font-semibold tabular-nums">
        {children}
      </dd>
    </div>
  );
}

export function DashboardStats() {
  const { status, operators } = useWebSocket();
  const { active, connected, selected } = useWebRTC();
  const incoming = useClientState((state) => state.incoming.length);
  const calling = useClientState((state) => state.outgoing.length > 0);
  // The most relevant session: the selected one if it is live, else any live one.
  const current = active.find((session) => session.id === selected?.id) ?? active[0];

  return (
    <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border border-line bg-line md:grid-cols-5">
      <Stat label="Online operators">{operators.filter((item) => item.online).length}</Stat>
      <Stat label="Active WebRTC sessions">{connected.length}</Stat>
      <Stat label="Incoming requests">{incoming}</Stat>
      <Stat label="Connection status">
        <PhaseStatus phase={current?.phase ?? (calling ? "connecting" : "disconnected")} />
      </Stat>
      <div className="max-md:col-span-2">
        <Stat label="Signaling server">
          <SocketStatusLabel status={status} />
        </Stat>
      </div>
    </dl>
  );
}
