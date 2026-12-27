import { Phone, PhoneIncoming, PhoneOff } from "lucide-react";
import { useEffect, useRef } from "react";
import { useClient, useClientState } from "../hooks/useCommunication";
import { ROLE_LABELS } from "../types/communication";

export function IncomingVoiceCall({ onAnswered }: { onAnswered(): void }) {
  const client = useClient();
  const call = useClientState((state) => (state.call?.phase === "incoming" ? state.call : null));
  const dialog = useRef<HTMLDialogElement>(null);
  const open = call !== null;

  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);

  return (
    <dialog
      ref={dialog}
      aria-labelledby="voice-title"
      onCancel={(event) => event.preventDefault()}
      className="m-auto w-[min(26rem,calc(100vw-2rem))] rounded-lg border border-line bg-panel p-6 text-ink backdrop:bg-black/60"
    >
      {call && (
        <>
          <div className="flex items-center gap-3">
            <PhoneIncoming className="size-6 text-accent" aria-hidden />
            <h2 id="voice-title" className="text-lg font-semibold">
              Incoming voice call
            </h2>
          </div>
          <p className="mt-5 break-words font-semibold">{call.peer.name}</p>
          <p className="mb-5 text-sm text-muted">
            {ROLE_LABELS[call.peer.role]} · ID: {call.peer.userId}
          </p>
          <div className="flex gap-3">
            <button
              type="button"
              className="btn btn-primary flex-1"
              onClick={() => {
                client.select(call.sessionId);
                onAnswered();
                void client.voice.answer();
              }}
            >
              <Phone className="size-4" aria-hidden /> Answer
            </button>
            <button
              type="button"
              className="btn btn-danger flex-1"
              onClick={() => client.voice.hangUp()}
            >
              <PhoneOff className="size-4" aria-hidden /> Decline
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}
