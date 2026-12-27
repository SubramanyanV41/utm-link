import { PhoneIncoming } from "lucide-react";
import { useEffect, useRef } from "react";
import { useClient, useClientState } from "../hooks/useCommunication";
import { ROLE_LABELS } from "../types/communication";

export function IncomingCallModal({ onAccepted }: { onAccepted(): void }) {
  const client = useClient();
  const request = useClientState((state) => state.incoming[0]);
  const waiting = useClientState((state) => state.incoming.length);
  const dialog = useRef<HTMLDialogElement>(null);
  const open = request !== undefined;

  useEffect(() => {
    if (open) dialog.current?.showModal();
    else dialog.current?.close();
  }, [open]);

  return (
    <dialog
      ref={dialog}
      aria-labelledby="incoming-title"
      // Escape must not silently hide a request that still needs an answer.
      onCancel={(event) => event.preventDefault()}
      className="m-auto w-[min(26rem,calc(100vw-2rem))] rounded-lg border border-line bg-panel p-6 text-ink backdrop:bg-black/60"
    >
      {request && (
        <>
          <div className="flex items-center gap-3">
            <PhoneIncoming className="size-6 text-accent" aria-hidden />
            <h2 id="incoming-title" className="text-lg font-semibold">
              Incoming communication request
            </h2>
          </div>
          <dl className="my-5 grid grid-cols-[auto_1fr] gap-x-4 gap-y-1.5 text-sm">
            <dt className="text-muted">From</dt>
            <dd className="break-words font-semibold">{request.peer.name}</dd>
            <dt className="text-muted">Role</dt>
            <dd>{ROLE_LABELS[request.peer.role]}</dd>
            <dt className="text-muted">Operator ID</dt>
            <dd className="break-all">{request.peer.userId}</dd>
          </dl>
          {waiting > 1 && (
            <p className="mb-4 text-sm text-muted">{waiting - 1} more waiting after this one.</p>
          )}
          <div className="flex gap-3">
            <button
              type="button"
              className="btn btn-primary flex-1"
              onClick={() => {
                client.accept(request.sessionId);
                onAccepted();
              }}
            >
              Accept
            </button>
            <button
              type="button"
              className="btn btn-danger flex-1"
              onClick={() => client.reject(request.sessionId)}
            >
              Reject
            </button>
          </div>
        </>
      )}
    </dialog>
  );
}
