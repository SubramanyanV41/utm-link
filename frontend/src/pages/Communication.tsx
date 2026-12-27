import { ArrowLeft, X } from "lucide-react";
import { useState } from "react";
import { ChatWindow } from "../components/ChatWindow";
import { PhaseStatus } from "../components/ConnectionStatus";
import { DiagnosticsPanel, SecurityPanel } from "../components/DiagnosticsPanel";
import { EventLog } from "../components/EventLog";
import { useClient } from "../hooks/useCommunication";
import { useWebRTC } from "../hooks/useWebRTC";

export function Communication({ onFindOperators }: { onFindOperators(): void }) {
  const client = useClient();
  const { sessions, selected } = useWebRTC();
  const [details, setDetails] = useState(false);

  if (!selected) {
    return (
      <div className="flex flex-1 flex-col items-start gap-4 p-5">
        <h1 className="text-xl font-semibold">Communications</h1>
        <p className="max-w-prose text-muted">
          No conversation yet. Connect to an operator who is online; the conversation opens here
          once they accept.
        </p>
        <button type="button" className="btn btn-primary" onClick={onFindOperators}>
          Find an operator
        </button>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 max-md:flex-col">
      <h1 className="sr-only">Communications</h1>
      <nav
        aria-label="Conversations"
        className={`shrink-0 overflow-auto border-line max-md:flex max-md:border-b md:w-56 md:border-r ${
          sessions.length < 2 ? "max-md:hidden" : ""
        }`}
      >
        {sessions.map((session) => {
          const current = session.id === selected.id;
          return (
            <div
              key={session.id}
              className={`flex items-center border-line md:border-b ${current ? "bg-raised" : ""}`}
            >
              <button
                type="button"
                aria-current={current || undefined}
                className="min-w-0 flex-1 px-4 py-3 text-left"
                onClick={() => client.select(session.id)}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="truncate font-semibold">{session.peer.name}</span>
                  {session.unread > 0 && (
                    <span className="rounded-full bg-accent-strong px-2 text-xs font-semibold">
                      {session.unread}
                    </span>
                  )}
                </span>
                <PhaseStatus phase={session.phase} />
              </button>
              {session.endedAt !== null && (
                <button
                  type="button"
                  aria-label={`Remove the ended conversation with ${session.peer.name}`}
                  className="mr-2 rounded p-2 text-muted hover:text-ink"
                  onClick={() => client.removeEndedSession(session.id)}
                >
                  <X className="size-4" aria-hidden />
                </button>
              )}
            </div>
          );
        })}
      </nav>

      {/* Keyed, so that a half-typed message never moves to another operator. */}
      <ChatWindow
        key={selected.peer.userId}
        session={selected}
        onShowDetails={() => setDetails(true)}
      />

      <aside
        aria-label="Connection details"
        className={`w-80 shrink-0 flex-col overflow-y-auto border-line bg-panel xl:flex xl:border-l ${
          details ? "max-xl:fixed max-xl:inset-0 max-xl:z-20 max-xl:flex max-xl:w-full" : "hidden"
        }`}
      >
        <button
          type="button"
          className="m-3 mb-0 inline-flex items-center gap-2 self-start rounded p-2 text-sm text-accent xl:hidden"
          onClick={() => setDetails(false)}
        >
          <ArrowLeft className="size-4" aria-hidden /> Back to chat
        </button>
        <SecurityPanel session={selected} />
        <DiagnosticsPanel session={selected} />
        <EventLog className="h-72 shrink-0 border-t border-line" />
      </aside>
    </div>
  );
}
