import { LockKeyhole } from "lucide-react";
import { isSecure } from "../hooks/useWebRTC";
import {
  PHASE_LABELS,
  type Phase,
  type SessionView,
  type SocketStatus,
} from "../types/communication";

type Tone = "ok" | "busy" | "bad" | "idle";

const TONES: Record<Tone, { dot: string; text: string }> = {
  ok: { dot: "bg-ok", text: "text-ok" },
  busy: { dot: "bg-warn", text: "text-warn" },
  bad: { dot: "bg-bad", text: "text-bad" },
  idle: { dot: "bg-muted", text: "text-muted" },
};

export function StatusDot({ tone, label }: { tone: Tone; label: string }) {
  return (
    <span className={`inline-flex items-center gap-2 text-sm ${TONES[tone].text}`}>
      <span className={`size-2 shrink-0 rounded-full ${TONES[tone].dot}`} aria-hidden />
      {label}
    </span>
  );
}

const PHASE_TONES: Record<Phase, Tone> = {
  disconnected: "idle",
  connecting: "busy",
  signaling: "busy",
  ice: "busy",
  securing: "busy",
  connected: "ok",
  reconnecting: "busy",
  failed: "bad",
};

export function PhaseStatus({ phase }: { phase: Phase }) {
  return <StatusDot tone={PHASE_TONES[phase]} label={PHASE_LABELS[phase]} />;
}

const SOCKET: Record<SocketStatus, { tone: Tone; label: string }> = {
  connecting: { tone: "busy", label: "Connecting" },
  connected: { tone: "ok", label: "Connected" },
  reconnecting: { tone: "busy", label: "Reconnecting" },
  closed: { tone: "bad", label: "Disconnected" },
};

export function SocketStatusLabel({ status }: { status: SocketStatus }) {
  return <StatusDot {...SOCKET[status]} />;
}

/** Shown only while the browser reports a working, encrypted peer connection. */
export function SecureIndicator({ session }: { session: SessionView }) {
  if (!isSecure(session)) return null;
  const { path } = session.diagnostics;
  return (
    <div
      data-testid="secure-indicator"
      className="flex items-center gap-3 rounded-md border border-ok/40 bg-ok/10 px-3 py-2"
    >
      <LockKeyhole className="size-5 shrink-0 text-ok" aria-hidden />
      <div>
        <p className="text-sm font-bold text-ok">SECURE PEER-TO-PEER CONNECTION</p>
        <p className="text-xs text-muted">
          {path === "relayed"
            ? "Encrypted end to end, passed on by a TURN relay that cannot read it"
            : path === "direct"
              ? "Encrypted, directly between both browsers"
              : "Encrypted; checking the network path"}
        </p>
      </div>
    </div>
  );
}
