import { useState } from "react";
import { useClient } from "../hooks/useCommunication";
import { useWebSocket } from "../hooks/useWebSocket";
import { OperatorCard } from "./OperatorCard";

interface Props {
  searchable?: boolean;
  onOpenChat(): void;
}

export function OperatorList({ searchable = false, onOpenChat }: Props) {
  const { account } = useClient();
  const { operators, isConnected } = useWebSocket();
  const [query, setQuery] = useState("");
  const wanted = query.trim().toLowerCase();
  const shown = operators.filter((operator) =>
    `${operator.name} ${operator.userId}`.toLowerCase().includes(wanted),
  );
  const isSupervisor = account.role === "traffic_manager" || account.role === "utm_admin";

  return (
    <section className="panel" aria-labelledby="operators-title">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <h2 id="operators-title" className="panel-title">
          Available operators
        </h2>
        {searchable && (
          <input
            type="search"
            aria-label="Search operators"
            placeholder="Search name or ID"
            className="field max-w-60 text-sm"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        )}
      </div>
      {shown.length > 0 ? (
        <ul className="divide-y divide-line">
          {shown.map((operator) => (
            <OperatorCard key={operator.userId} operator={operator} onOpenChat={onOpenChat} />
          ))}
        </ul>
      ) : (
        <p className="px-4 py-8 text-sm text-muted">
          {!isConnected
            ? "Operators appear here once the signaling server is connected."
            : wanted
              ? "No operator matches that search."
              : isSupervisor
                ? "Nobody else is online yet. Operators appear here as soon as they sign in."
                : "No traffic manager or administrator is online yet. Your role can connect to those."}
        </p>
      )}
    </section>
  );
}
