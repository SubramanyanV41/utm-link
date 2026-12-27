import { X } from "lucide-react";
import { useClient, useClientState } from "../hooks/useCommunication";

const STYLES = { info: "border-line", warning: "border-warn/60", error: "border-bad/60" };

export function Notices() {
  const client = useClient();
  const notices = useClientState((state) => state.notices);
  return (
    // In the page flow rather than floating, so a notice never covers a control.
    <div role="status" className="shrink-0">
      {notices.map((notice) => (
        <div
          key={notice.id}
          className={`flex items-start justify-between gap-3 border-b bg-raised px-5 py-2 text-sm ${STYLES[notice.level]}`}
        >
          <span className="min-w-0 break-words">{notice.text}</span>
          <button
            type="button"
            aria-label="Dismiss"
            className="shrink-0 rounded text-muted hover:text-ink"
            onClick={() => client.dismissNotice(notice.id)}
          >
            <X className="size-4" aria-hidden />
          </button>
        </div>
      ))}
    </div>
  );
}
