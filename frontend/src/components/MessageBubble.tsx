import { Check, CheckCheck, CircleAlert } from "lucide-react";
import type { ChatMessage } from "../types/communication";
import { clock } from "./format";

const KIND_LABELS = {
  message: null,
  operational_update: "Operational update",
  notification: "Notification",
};

const DELIVERY = {
  sent: { icon: Check, label: "Sent", style: "text-muted" },
  delivered: { icon: CheckCheck, label: "Delivered", style: "text-ok" },
  failed: { icon: CircleAlert, label: "Delivery not confirmed", style: "text-bad" },
};

export function MessageBubble({ message }: { message: ChatMessage }) {
  if (message.direction === "system") {
    return (
      <li className="py-1 text-center text-xs text-muted">
        {message.text} · {clock(message.time)}
      </li>
    );
  }
  const own = message.direction === "out";
  const kind = KIND_LABELS[message.kind];
  const delivery = message.delivery && DELIVERY[message.delivery];
  return (
    <li className={`flex flex-col ${own ? "items-end" : "items-start"}`}>
      <p className="mb-1 text-xs text-muted">
        <span className="font-semibold text-ink">{own ? "You" : message.senderName}</span>{" "}
        <time dateTime={new Date(message.time).toISOString()}>{clock(message.time)}</time>
      </p>
      <div
        className={`max-w-[85%] rounded-lg border px-3 py-2 ${
          own ? "border-accent-strong bg-accent-strong/35" : "border-line bg-raised"
        }`}
      >
        {kind && <p className="mb-0.5 text-xs font-semibold text-accent">{kind}</p>}
        <p className="whitespace-pre-wrap break-words">{message.text}</p>
      </div>
      {delivery && (
        <p className={`mt-1 flex items-center gap-1 text-xs ${delivery.style}`}>
          <delivery.icon className="size-3.5" aria-hidden /> {delivery.label}
        </p>
      )}
    </li>
  );
}
