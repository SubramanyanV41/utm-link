import { Mic, MicOff, Phone, PhoneOff } from "lucide-react";
import { useEffect, useState } from "react";
import { useClient, useClientState } from "../hooks/useCommunication";
import { time } from "../services/voice";
import type { Phase, VoiceCall } from "../types/communication";

function CallTimer({ since }: { since: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span className="font-mono tabular-nums">{time(Math.max(0, now - since))}</span>;
}

function status(call: VoiceCall, phase: Phase | undefined): string {
  if (call.phase === "outgoing") return "Calling";
  if (call.phase === "answering") return "Allow the microphone to answer";
  if (phase !== "connected") return "Reconnecting";
  if (call.peerMuted) return "The other operator is muted";
  if (call.silent) return "No audio is arriving";
  return "Voice call";
}

/** Shown above every page, so that a live microphone is never out of sight. */
export function CallBar() {
  const client = useClient();
  const call = useClientState((state) => state.call);
  const phase = useClientState(
    (state) => state.sessions.find((session) => session.id === state.call?.sessionId)?.phase,
  );
  if (!call || call.phase === "incoming") return null;
  const active = call.phase === "active";

  return (
    <section
      aria-label="Voice call"
      className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-ok/40 bg-ok/10 px-5 py-2"
    >
      <div className="flex min-w-0 items-center gap-3">
        <Phone className="size-5 shrink-0 text-ok" aria-hidden />
        <div className="min-w-0">
          <p className="truncate text-sm font-semibold">{call.peer.name}</p>
          <p className="text-xs text-muted">
            <span role="status">{status(call, phase)}</span>
            {call.connectedAt !== null && (
              <>
                {" · "}
                <CallTimer since={call.connectedAt} />
              </>
            )}
          </p>
        </div>
      </div>
      <div className="flex gap-2">
        {active && (
          <button
            type="button"
            aria-pressed={call.muted}
            className={`btn btn-secondary ${call.muted ? "text-warn" : ""}`}
            onClick={() => void client.voice.setMuted(!call.muted)}
          >
            {call.muted ? (
              <MicOff className="size-4" aria-hidden />
            ) : (
              <Mic className="size-4" aria-hidden />
            )}
            {call.muted ? "Unmute" : "Mute"}
          </button>
        )}
        <button type="button" className="btn btn-danger" onClick={() => client.voice.hangUp()}>
          <PhoneOff className="size-4" aria-hidden /> Hang up
        </button>
      </div>
    </section>
  );
}
