import type { ReactNode } from "react";
import { isSecure } from "../hooks/useWebRTC";
import { useClientState } from "../hooks/useCommunication";
import { useWebSocket } from "../hooks/useWebSocket";
import type { SessionView } from "../types/communication";
import { SecureIndicator } from "./ConnectionStatus";
import { candidateType } from "./format";

const GOOD = new Set(["connected", "completed", "complete", "open", "stable"]);
const BAD = new Set(["failed", "disconnected"]);

function Row({ label, value }: { label: string; value: ReactNode }) {
  const tone =
    typeof value !== "string" ? "" : GOOD.has(value) ? "text-ok" : BAD.has(value) ? "text-bad" : "";
  return (
    <div className="flex justify-between gap-4 py-1.5">
      <dt className="text-muted">{label}</dt>
      <dd className={`text-right font-mono text-[13px] ${tone}`}>{value ?? "–"}</dd>
    </div>
  );
}

/** Values as reported by the browser's WebRTC API, not our interpretation of them. */
export function DiagnosticsPanel({ session }: { session: SessionView | null }) {
  const { status } = useWebSocket();
  const d = session?.diagnostics;
  const call = useClientState((state) => state.call);
  const voice = call?.phase === "active" && call.sessionId === session?.id ? d?.voice : null;
  return (
    <section aria-labelledby="diagnostics-title" className="p-4">
      <h2 id="diagnostics-title" className="panel-title mb-2">
        Connection diagnostics
      </h2>
      <dl className="divide-y divide-line/60 text-sm">
        <Row label="WebSocket" value={status} />
        <Row label="Peer connection" value={d?.connectionState} />
        <Row label="ICE connection" value={d?.iceConnectionState} />
        <Row label="ICE gathering" value={d?.iceGatheringState} />
        <Row label="SDP signaling" value={d?.signalingState} />
        <Row label="DataChannel" value={d?.channelState} />
        <Row label="Time to connect" value={d?.setupMs != null ? `${d.setupMs} ms` : null} />
        <Row label="Round trip" value={d?.roundTripMs != null ? `${d.roundTripMs} ms` : null} />
        <Row label="Attempt" value={d?.attempt || null} />
        {voice && (
          <>
            <Row label="Voice codec" value={voice.codec} />
            <Row label="Voice encryption" value={voice.cipher} />
            <Row label="Voice packets received" value={voice.packets} />
            <Row label="Voice packet loss" value={`${voice.lossPercent} %`} />
            <Row label="Voice jitter" value={`${voice.jitterMs} ms`} />
          </>
        )}
      </dl>
    </section>
  );
}

export function SecurityPanel({ session }: { session: SessionView }) {
  const d = session.diagnostics;
  const secure = isSecure(session);
  return (
    <section aria-labelledby="security-title" className="border-b border-line p-4">
      <h2 id="security-title" className="panel-title mb-2">
        Security
      </h2>
      {secure ? (
        <SecureIndicator session={session} />
      ) : (
        <p className="rounded-md border border-line px-3 py-2 text-sm text-muted">
          No secure connection at the moment
        </p>
      )}
      <dl className="mt-2 divide-y divide-line/60 text-sm">
        <Row label="WebRTC" value={d.connectionState} />
        <Row label="DTLS transport" value={d.dtlsState} />
        <Row label="DTLS cipher" value={d.dtlsCipher} />
        <Row label="DataChannel" value={d.channelState} />
        <Row label="ICE" value={d.iceConnectionState} />
        <Row
          label="Path"
          value={d.path === "relayed" ? "TURN relay" : d.path === "direct" ? "Direct" : null}
        />
        <Row label="Local candidate" value={candidateType(d.localCandidate)} />
        <Row label="Remote candidate" value={candidateType(d.remoteCandidate)} />
      </dl>
      {secure && (
        <div className="mt-3 rounded-md bg-base p-3">
          <p className="text-xs text-muted">Security code</p>
          {session.securityCode ? (
            <>
              <p data-testid="security-code" className="my-1 font-mono text-sm">
                {session.securityCode}
              </p>
              <p className="text-xs text-muted">
                Read it to the other operator by radio or phone. If both match, nobody is
                intercepting this connection.
              </p>
            </>
          ) : (
            <p className="mt-1 text-xs text-muted">
              Open this page over HTTPS to get a code both operators can compare.
            </p>
          )}
        </div>
      )}
    </section>
  );
}
