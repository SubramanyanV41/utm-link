import { duration } from "../components/format";
import { useClient, useClientState } from "../hooks/useCommunication";

export function History() {
  const client = useClient();
  const history = useClientState((state) => state.history);
  if (history.length === 0) {
    return <p className="text-muted">Sessions are listed here after they end.</p>;
  }
  return (
    <div className="flex flex-col items-start gap-4">
      <div className="panel w-full overflow-x-auto">
        <table className="w-full min-w-[40rem] text-left text-sm">
          <thead className="border-b border-line text-xs text-muted">
            <tr>
              {["Operator", "Started", "Duration", "Requested by", "Path", "Result"].map((title) => (
                <th key={title} scope="col" className="px-4 py-3 font-medium">
                  {title}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {history.map((entry) => (
              <tr key={entry.id}>
                <td className="px-4 py-3">
                  <span className="font-semibold">{entry.peer.name}</span>{" "}
                  <span className="text-muted">{entry.peer.userId}</span>
                </td>
                <td className="px-4 py-3">
                  {new Date(entry.startedAt).toLocaleString([], {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </td>
                <td className="px-4 py-3">{duration(entry.endedAt - entry.startedAt)}</td>
                <td className="px-4 py-3">{entry.initiator ? "You" : entry.peer.name}</td>
                <td className="px-4 py-3">
                  {entry.path === "relayed" ? "TURN relay" : entry.path === "direct" ? "Direct" : "–"}
                </td>
                <td className={`px-4 py-3 ${entry.connected ? "" : "text-bad"}`}>{entry.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted">
        Kept in this browser only. Message contents are never stored.
      </p>
      <button type="button" className="btn btn-secondary" onClick={() => client.clearHistory()}>
        Clear history
      </button>
    </div>
  );
}
