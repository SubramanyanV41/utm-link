import { PhaseStatus } from "../components/ConnectionStatus";
import { shortClock } from "../components/format";
import { useClient } from "../hooks/useCommunication";
import { useWebRTC } from "../hooks/useWebRTC";
import { ROLE_LABELS } from "../types/communication";

export function Sessions({ onOpenChat }: { onOpenChat(): void }) {
  const client = useClient();
  const { active } = useWebRTC();
  if (active.length === 0) {
    return <p className="text-muted">No sessions are active.</p>;
  }
  return (
    <ul className="panel divide-y divide-line">
      {active.map((session) => (
        <li key={session.id} className="flex flex-wrap items-center justify-between gap-4 p-4">
          <div className="min-w-0">
            <p className="truncate font-semibold">{session.peer.name}</p>
            <p className="text-sm text-muted">
              {ROLE_LABELS[session.peer.role]} · since {shortClock(session.startedAt)}
              {session.diagnostics.path === "direct" && " · direct"}
              {session.diagnostics.path === "relayed" && " · relayed by TURN"}
            </p>
            <PhaseStatus phase={session.phase} />
          </div>
          <div className="flex gap-2">
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => {
                client.select(session.id);
                onOpenChat();
              }}
            >
              Open
            </button>
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => client.terminate(session.id)}
            >
              End
            </button>
          </div>
        </li>
      ))}
    </ul>
  );
}
