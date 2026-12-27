import { Activity, Phone, RotateCcw, SendHorizontal, Unplug } from "lucide-react";
import { type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from "react";
import { useClient, useClientState } from "../hooks/useCommunication";
import { isSecure } from "../hooks/useWebRTC";
import { type ContentKind, ROLE_LABELS, type SessionView } from "../types/communication";
import { PhaseStatus, SecureIndicator } from "./ConnectionStatus";
import { MessageBubble } from "./MessageBubble";

interface Props {
  session: SessionView;
  onShowDetails(): void;
}

export function ChatWindow({ session, onShowDetails }: Props) {
  const client = useClient();
  const peerOnline = useClientState((state) =>
    state.operators.some((item) => item.userId === session.peer.userId && item.online),
  );
  const inCall = useClientState((state) => state.call !== null);
  const [text, setText] = useState("");
  const [kind, setKind] = useState<ContentKind>("message");
  const [failed, setFailed] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const ended = session.endedAt !== null;
  const ready = isSecure(session);

  useEffect(() => {
    list.current?.scrollTo({ top: list.current.scrollHeight });
  }, [session.messages]);

  // Messages that arrive while the conversation is on screen count as read.
  useEffect(() => {
    if (session.unread > 0) client.select(session.id);
  }, [client, session.id, session.unread]);

  function submit(event?: FormEvent) {
    event?.preventDefault();
    const trimmed = text.trim();
    if (!trimmed || !ready) return;
    const sent = client.sendMessage(session.id, kind, trimmed);
    setFailed(!sent); // on failure the text stays, so nothing typed is lost
    if (sent) setText("");
  }

  function onKeyDown(event: KeyboardEvent) {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      submit();
    }
  }

  return (
    <section
      className="flex min-h-0 min-w-0 flex-1 flex-col"
      aria-label={`Chat with ${session.peer.name}`}
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
        <div className="min-w-0">
          <h2 className="truncate font-semibold">{session.peer.name}</h2>
          <p className="truncate text-xs text-muted">
            {ROLE_LABELS[session.peer.role]} · ID: {session.peer.userId}
          </p>
          <PhaseStatus phase={session.phase} />
        </div>
        <div className="flex flex-wrap gap-2">
          {!ended && (
            <button
              type="button"
              aria-label={`Call ${session.peer.name}`}
              className="btn btn-primary"
              disabled={!ready || inCall}
              onClick={() => void client.voice.start(session.id, session.peer)}
            >
              <Phone className="size-4" aria-hidden /> Call
            </button>
          )}
          <button type="button" className="btn btn-secondary xl:hidden" onClick={onShowDetails}>
            <Activity className="size-4" aria-hidden /> Details
          </button>
          {ended ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={!peerOnline}
              onClick={() => client.connect(session.peer)}
            >
              <RotateCcw className="size-4" aria-hidden /> Connect again
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-danger"
              onClick={() => client.terminate(session.id)}
            >
              <Unplug className="size-4" aria-hidden /> End session
            </button>
          )}
        </div>
      </header>

      {ready && (
        <div className="border-b border-line p-3 xl:hidden">
          <SecureIndicator session={session} />
        </div>
      )}

      <div ref={list} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
        <ol className="flex flex-col gap-4" aria-live="polite" aria-label="Messages">
          {session.messages.map((message) => (
            <MessageBubble key={message.id} message={message} />
          ))}
        </ol>
      </div>

      <form onSubmit={submit} className="border-t border-line p-3">
        {failed && (
          <p role="alert" className="mb-2 text-sm text-bad">
            Not sent: the connection is not ready. Try again in a moment.
          </p>
        )}
        <div className="flex flex-wrap items-end gap-2">
          <select
            aria-label="Message type"
            className="field h-11 text-sm sm:w-auto"
            value={kind}
            onChange={(event) => setKind(event.target.value as ContentKind)}
          >
            <option value="message">Message</option>
            <option value="operational_update">Operational update</option>
            <option value="notification">Notification</option>
          </select>
          <textarea
            aria-label="Message"
            rows={1}
            maxLength={4000}
            className="field min-h-11 min-w-40 flex-1 resize-none [field-sizing:content] max-h-40"
            placeholder={
              ready
                ? "Type a message"
                : ended
                  ? "This session has ended"
                  : "Available when the secure connection is open"
            }
            disabled={ended}
            value={text}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={onKeyDown}
          />
          <button type="submit" className="btn btn-primary h-11" disabled={!ready || !text.trim()}>
            <SendHorizontal className="size-4" aria-hidden /> Send
          </button>
        </div>
      </form>
    </section>
  );
}
