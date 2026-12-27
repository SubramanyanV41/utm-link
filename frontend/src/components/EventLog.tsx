import { useEffect, useRef } from "react";
import { useClientState } from "../hooks/useCommunication";
import { clock } from "./format";

const LEVELS = { info: "", success: "text-ok", warning: "text-warn", error: "text-bad" };

/** Every line comes from an event in the services; nothing here is sample data. */
export function EventLog({ className = "" }: { className?: string }) {
  const events = useClientState((state) => state.events);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [events]);

  return (
    <section aria-labelledby="log-title" className={`flex min-h-0 flex-col p-4 ${className}`}>
      <h2 id="log-title" className="panel-title mb-2">
        Event log
      </h2>
      <div
        ref={box}
        tabIndex={0}
        role="log"
        aria-labelledby="log-title"
        className="min-h-40 flex-1 overflow-y-auto rounded-md bg-base p-3 font-mono text-xs leading-relaxed"
      >
        {events.map((event) => (
          <p key={event.id} className={`break-words ${LEVELS[event.level]}`}>
            <span className="text-muted">[{clock(event.time)}]</span> {event.text}
          </p>
        ))}
      </div>
    </section>
  );
}
