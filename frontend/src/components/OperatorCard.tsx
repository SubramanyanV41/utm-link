import { Link2, MessageSquare, X } from "lucide-react";
import { useClient, useClientState } from "../hooks/useCommunication";
import { type Operator, ROLE_LABELS } from "../types/communication";
import { PhaseStatus, StatusDot } from "./ConnectionStatus";

interface Props {
  operator: Operator;
  onOpenChat(): void;
}

export function OperatorCard({ operator, onOpenChat }: Props) {
  const client = useClient();
  const session = useClientState((state) =>
    state.sessions.find((item) => item.endedAt === null && item.peer.userId === operator.userId),
  );
  const request = useClientState((state) =>
    state.outgoing.find((item) => item.peer.userId === operator.userId),
  );

  return (
    <li className="flex items-center justify-between gap-4 px-4 py-3">
      <div className="min-w-0">
        <p className="truncate font-semibold">{operator.name}</p>
        <p className="truncate text-sm text-muted">
          {ROLE_LABELS[operator.role]} · ID: {operator.userId}
        </p>
        <div className="mt-1">
          {session ? (
            <PhaseStatus phase={session.phase} />
          ) : (
            <StatusDot
              tone={operator.online ? "ok" : "idle"}
              label={operator.online ? "Online" : "Offline"}
            />
          )}
        </div>
      </div>
      {session ? (
        <button
          type="button"
          className="btn btn-secondary shrink-0"
          onClick={() => {
            client.select(session.id);
            onOpenChat();
          }}
        >
          <MessageSquare className="size-4" aria-hidden /> Open
        </button>
      ) : request ? (
        <div className="flex shrink-0 items-center gap-2">
          <span className="text-sm text-warn" role="status">
            Waiting for answer
          </span>
          <button
            type="button"
            aria-label={`Cancel the request to ${operator.name}`}
            className="btn btn-secondary px-3"
            disabled={!request.sessionId}
            onClick={() => client.cancelRequest(request.ref)}
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
      ) : (
        <button
          type="button"
          aria-label={`Connect to ${operator.name}`}
          className="btn btn-primary shrink-0"
          disabled={!operator.online}
          onClick={() => client.connect(operator)}
        >
          <Link2 className="size-4" aria-hidden /> Connect
        </button>
      )}
    </li>
  );
}
